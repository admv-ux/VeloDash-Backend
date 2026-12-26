import { assertPublicHost } from "./catalogue-source";
import { createServiceLogger } from "../utils/logger";

const log = createServiceLogger("ImageProbe");

/**
 * Asking a server whether a URL is a picture, instead of guessing from it.
 *
 * The importer used to decide by shape alone: a path ending .jpg, or a
 * format= in the query. That is right about Shopify and wrong about half
 * the grocery trade. Target serves every photo from
 * /is/image/Target/GUEST_abc?wid=600&fmt=webp, Kroger from
 * /product/images/large/front/0001111041700, and neither has an extension
 * anywhere in it. Both were dropped and counted, which is why a freshly
 * imported shelf can be twelve grey boxes with twelve good URLs behind it.
 *
 * So the ambiguous ones get asked. One HEAD, and the content type is the
 * answer: nobody has to maintain a list of retail CDNs, and a host that
 * changes its URLs tomorrow still works.
 *
 * Three things keep it from being expensive or dangerous:
 *
 * 1. It only ever sees URLs the shape rules could not settle. A normal
 *    Shopify or Walmart export never reaches it.
 * 2. The verdict is cached per host and path prefix, because a host that
 *    serves pictures at /is/image/ serves them for every row. A 2000-row
 *    import from one retailer costs one request, not two thousand.
 * 3. It is an outbound call to an address somebody pasted into an admin
 *    form, so it goes through the same host guard the catalogue fetcher
 *    uses. Without it this is a port scanner for the cluster's own
 *    services.
 */

const PROBE_TIMEOUT_MS = 6_000;
/** A ceiling on how many distinct shapes one import may ask about. */
const MAX_PROBES = 40;
const USER_AGENT = "VeloDash-Catalogue-Import/1.0";

/** Host plus the first two path segments: enough to tell a photo route from a page route. */
export function probeKey(url: URL): string {
    const segments = url.pathname.split("/").filter(Boolean).slice(0, 2);
    return `${url.host}/${segments.join("/")}`;
}

/**
 * One import's worth of probing, with its own cache and its own budget.
 *
 * Deliberately per import rather than global: a retailer that fixes its
 * image hosting should not have to wait for a process restart to be
 * believed.
 */
export class ImageProber {
    private verdicts = new Map<string, boolean>();
    private spent = 0;

    /** How many requests this import actually made. */
    get probes(): number {
        return this.spent;
    }

    async isImage(raw: string): Promise<boolean> {
        let url: URL;
        try {
            url = new URL(raw);
        } catch {
            return false;
        }
        if (url.protocol !== "http:" && url.protocol !== "https:") return false;

        const key = probeKey(url);
        const known = this.verdicts.get(key);
        if (known !== undefined) return known;

        // Out of budget. Not "no": an unanswered question is not a refusal,
        // and saying no here would drop pictures for a reason the operator
        // can neither see nor fix.
        if (this.spent >= MAX_PROBES) return false;

        this.spent++;
        const verdict = await this.ask(url);
        this.verdicts.set(key, verdict);
        return verdict;
    }

    private async ask(url: URL): Promise<boolean> {
        try {
            await assertPublicHost(url.hostname);
        } catch {
            return false;
        }

        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
        try {
            let res = await fetch(url.toString(), {
                method: "HEAD",
                signal: controller.signal,
                headers: { "User-Agent": USER_AGENT, Accept: "image/*" },
            });
            // Plenty of CDNs answer HEAD with 403 or 405 and the same URL
            // with 200 on GET. One byte settles it without pulling the file.
            if (!res.ok) {
                res = await fetch(url.toString(), {
                    method: "GET",
                    signal: controller.signal,
                    headers: {
                        "User-Agent": USER_AGENT,
                        Accept: "image/*",
                        Range: "bytes=0-0",
                    },
                });
            }
            if (!res.ok && res.status !== 206) return false;
            const type = (res.headers.get("content-type") || "").toLowerCase();
            return type.startsWith("image/");
        } catch (e) {
            log.debug("Could not ask about a picture", {
                host: url.host,
                error: (e as Error).message,
            });
            return false;
        } finally {
            clearTimeout(timer);
        }
    }
}

/**
 * What a picture link looks like, before anybody is asked anything.
 *
 * Lives here rather than beside the importer so the admin screens can use it
 * too: the importer imports the concierge service, so the concierge service
 * cannot import the importer back.
 */
const IMAGE_PATH = /\.(jpe?g|png|webp|gif|avif)$/i;
const IMAGE_QUERY = /(^|&)(format|fmt|fm|ext)=(jpe?g|png|webp|avif|gif)(&|$)/i;
/** Adobe Scene7, which Target and a long tail of chains serve every photo from. */
const IMAGE_ROUTE = /\/is\/image\//i;

/** The URL, if its shape alone says picture. Null means "ask", not "no". */
export function looksLikeImage(raw: unknown): string | null {
    if (typeof raw !== "string") return null;
    const value = raw.trim();
    if (!/^https?:\/\//i.test(value)) return null;
    try {
        const url = new URL(value);
        if (IMAGE_PATH.test(url.pathname)) return value;
        if (IMAGE_ROUTE.test(url.pathname)) return value;
        if (IMAGE_QUERY.test(url.search.replace(/^\?/, ""))) return value;
        return null;
    } catch {
        return null;
    }
}

/**
 * The URL if it is a picture, or a sentence saying why it is not.
 *
 * For the admin screens, where somebody pastes one link and presses save.
 * Three of the chain marks on this platform were a Google share link and a
 * logo site's product page: all three saved without complaint and all three
 * showed a broken image on every storefront of that chain. A page accepted
 * silently is worse than a paste refused out loud.
 */
export async function assertPicture(raw: string): Promise<string> {
    const value = String(raw || "").trim();
    if (!/^https?:\/\//i.test(value)) {
        throw new Error("A picture link has to start with http or https.");
    }
    const byShape = looksLikeImage(value);
    if (byShape) return byShape;
    if (await new ImageProber().isImage(value)) return value;
    throw new Error(
        "That link is not a picture. Open it: if it shows a page rather than " +
        "the image on its own, right click the image and copy the image address.",
    );
}
