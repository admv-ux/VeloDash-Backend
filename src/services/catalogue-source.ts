import dns from "dns/promises";
import net from "net";
import { createServiceLogger } from "../utils/logger";

const log = createServiceLogger("CatalogueSource");

/**
 * Fetching a catalogue from a link instead of a paste.
 *
 * The importer only ever took a paste, and the standing feeds only ever
 * *received* a webhook, so getting a menu in meant either an Apify account
 * wired to call us or somebody copying a few hundred rows of JSON into a
 * box by hand. Neither is a way to stock 73 chains.
 *
 * A link closes that: an Apify dataset's public items URL, a Google Sheet
 * published as CSV, a file on any host. It is the same rows the paste box
 * takes, fetched rather than typed, and it needs no API token because a
 * public dataset needs none.
 *
 * It is also an outbound request to an address somebody typed into an admin
 * form, which is the shape of every server-side request forgery there has
 * ever been. The guards below are not optional: this process can reach the
 * cluster's own services, the node's metadata endpoint and the database.
 */

/** Big enough for the 500-row import cap with room to spare, small enough to refuse a disk image. */
const MAX_BYTES = 12 * 1024 * 1024;
const TIMEOUT_MS = 30_000;
const MAX_REDIRECTS = 3;

export class CatalogueSourceError extends Error {}

/**
 * Is this address one of ours rather than one of theirs?
 *
 * Loopback, the private ranges, link-local (which is where a cloud node's
 * metadata service lives, and where the credentials are), and the IPv6
 * equivalents. A hostname that resolves to any of them is refused.
 */
export function isBlockedAddress(address: string): boolean {
    const ip = address.startsWith("::ffff:") ? address.slice(7) : address;

    if (net.isIPv4(ip)) {
        const [a, b] = ip.split(".").map(Number);
        if (a === 0 || a === 10 || a === 127) return true;
        if (a === 169 && b === 254) return true;          // link-local, incl. cloud metadata
        if (a === 172 && b >= 16 && b <= 31) return true;
        if (a === 192 && b === 168) return true;
        if (a === 100 && b >= 64 && b <= 127) return true; // carrier-grade NAT
        if (a >= 224) return true;                         // multicast and reserved
        return false;
    }

    if (net.isIPv6(ip)) {
        const lower = ip.toLowerCase();
        if (lower === "::" || lower === "::1") return true;
        if (lower.startsWith("fe80")) return true;         // link-local
        if (/^f[cd]/.test(lower)) return true;             // unique local
        return false;
    }

    // Not an address we can reason about, so not one we will call.
    return true;
}

/** Every address a hostname answers with has to be allowed, not just the first. */
export async function assertPublicHost(hostname: string): Promise<void> {
    if (net.isIP(hostname)) {
        if (isBlockedAddress(hostname)) {
            throw new CatalogueSourceError("That address is not one we will fetch from.");
        }
        return;
    }
    let records: Array<{ address: string }>;
    try {
        records = await dns.lookup(hostname, { all: true });
    } catch {
        throw new CatalogueSourceError(`Could not find ${hostname}.`);
    }
    if (records.length === 0 || records.some((r) => isBlockedAddress(r.address))) {
        throw new CatalogueSourceError("That address is not one we will fetch from.");
    }
}

/**
 * The URL we will actually call.
 *
 * An Apify dataset seen in a browser is a console page, not the rows. Pasting
 * what is on screen is what anybody will do, so the console form is rewritten
 * into the items endpoint rather than refused with a lecture.
 */
export function normaliseSourceUrl(raw: string): URL {
    let url: URL;
    try {
        url = new URL(String(raw || "").trim());
    } catch {
        throw new CatalogueSourceError("That does not look like a web address.");
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") {
        throw new CatalogueSourceError("Only http and https addresses can be fetched.");
    }

    const console = /^console\.apify\.com$/i.test(url.hostname)
        && url.pathname.match(/\/datasets?\/([A-Za-z0-9_-]+)/);
    if (console) {
        return new URL(
            `https://api.apify.com/v2/datasets/${console[1]}/items?clean=true&format=json`,
        );
    }
    // A dataset API URL with no format asked for returns JSON anyway, but
    // clean=true is what drops the empty and hidden rows Apify adds.
    if (/^api\.apify\.com$/i.test(url.hostname) && /\/datasets\/[^/]+\/items/.test(url.pathname)) {
        if (!url.searchParams.has("clean")) url.searchParams.set("clean", "true");
        if (!url.searchParams.has("format")) url.searchParams.set("format", "json");
    }
    return url;
}

/**
 * Rows from a link.
 *
 * JSON is taken as it comes: a list of rows, or an object with the list
 * under `items`, `data`, `products` or `results`, which covers every export
 * shape seen so far. Anything else is read as CSV, because a spreadsheet
 * published to the web is the one way somebody can build a menu by hand
 * without writing JSON.
 */
export async function fetchCatalogueRows(rawUrl: string): Promise<{
    rows: unknown[];
    format: "json" | "csv";
    url: string;
}> {
    let url = normaliseSourceUrl(rawUrl);

    let response: Response | null = null;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
        await assertPublicHost(url.hostname);
        const res = await fetch(url.toString(), {
            // Manual, so a redirect to 169.254.169.254 is checked like the
            // first address rather than followed blind.
            redirect: "manual",
            headers: {
                // A generic client name. The owner's own details are never
                // sent to somebody else's server.
                "User-Agent": "VeloDash-Catalogue-Import/1.0",
                Accept: "application/json, text/csv, text/plain;q=0.9, */*;q=0.5",
            },
            signal: AbortSignal.timeout(TIMEOUT_MS),
        }).catch((e) => {
            throw new CatalogueSourceError(`Could not reach that address: ${(e as Error).message}`);
        });

        if (res.status >= 300 && res.status < 400) {
            const location = res.headers.get("location");
            if (!location) throw new CatalogueSourceError("That address redirected to nowhere.");
            url = new URL(location, url);
            if (url.protocol !== "http:" && url.protocol !== "https:") {
                throw new CatalogueSourceError("That address redirected somewhere we will not follow.");
            }
            continue;
        }
        response = res;
        break;
    }

    if (!response) throw new CatalogueSourceError("That address redirected too many times.");
    if (!response.ok) {
        throw new CatalogueSourceError(
            `That address answered ${response.status}. A dataset has to be public for us to read it.`,
        );
    }

    const declared = Number(response.headers.get("content-length") || 0);
    if (declared > MAX_BYTES) {
        throw new CatalogueSourceError("That file is too large to import.");
    }
    const text = await response.text();
    if (text.length > MAX_BYTES) {
        throw new CatalogueSourceError("That file is too large to import.");
    }
    if (!text.trim()) throw new CatalogueSourceError("There was nothing at that address.");

    const parsed = tryJson(text);
    if (parsed !== undefined) {
        const rows = rowsFromJson(parsed);
        log.info("Fetched a catalogue by link", { url: url.toString(), rows: rows.length, format: "json" });
        return { rows, format: "json", url: url.toString() };
    }

    const rows = parseCsv(text);
    log.info("Fetched a catalogue by link", { url: url.toString(), rows: rows.length, format: "csv" });
    return { rows, format: "csv", url: url.toString() };
}

function tryJson(text: string): unknown | undefined {
    const head = text.trimStart()[0];
    if (head !== "{" && head !== "[") return undefined;
    try {
        return JSON.parse(text);
    } catch {
        return undefined;
    }
}

function rowsFromJson(parsed: unknown): unknown[] {
    if (Array.isArray(parsed)) return parsed;
    if (parsed && typeof parsed === "object") {
        for (const key of ["items", "data", "products", "results", "rows"]) {
            const value = (parsed as Record<string, unknown>)[key];
            if (Array.isArray(value)) return value;
        }
    }
    throw new CatalogueSourceError(
        "That link gave JSON, but no list of items in it. Expected a list, or an object with items, data, products or results.",
    );
}

/**
 * CSV into row objects, keyed by the header line.
 *
 * Hand-rolled rather than a dependency because the whole grammar is quotes,
 * doubled quotes and commas, and a spreadsheet export is the only thing that
 * will ever be fed to it.
 */
export function parseCsv(text: string): Array<Record<string, string>> {
    const rows: string[][] = [];
    let row: string[] = [];
    let field = "";
    let quoted = false;

    const endField = () => { row.push(field); field = ""; };
    const endRow = () => { endField(); rows.push(row); row = []; };

    const body = text.replace(/^\uFEFF/, "");
    for (let i = 0; i < body.length; i++) {
        const c = body[i];
        if (quoted) {
            if (c === '"') {
                if (body[i + 1] === '"') { field += '"'; i++; }
                else quoted = false;
            } else field += c;
            continue;
        }
        if (c === '"') { quoted = true; continue; }
        if (c === ",") { endField(); continue; }
        if (c === "\r") continue;
        if (c === "\n") { endRow(); continue; }
        field += c;
    }
    if (field !== "" || row.length > 0) endRow();

    const header = rows.shift();
    if (!header || header.length === 0) {
        throw new CatalogueSourceError("That file has no header row, so there is no way to read it.");
    }
    const keys = header.map((h) => h.trim());
    return rows
        .filter((r) => r.some((cell) => cell.trim() !== ""))
        .map((r) => {
            const out: Record<string, string> = {};
            keys.forEach((key, i) => { if (key) out[key] = (r[i] ?? "").trim(); });
            return out;
        });
}
