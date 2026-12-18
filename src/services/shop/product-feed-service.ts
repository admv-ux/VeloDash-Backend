import { AppDataSource } from "../../db/data-source";
import { ShopProduct } from "../../models/shop-product";
import { xmlEscape, productPath } from "./sitemap-service";
import { shopImageUrl } from "../../config/shop-image-proxy";
import { createServiceLogger } from "../../utils/logger";

const log = createServiceLogger("ProductFeedService");

/**
 * The Google Merchant Center product feed.
 *
 * Free Shopping listings are the cheapest route to buyers we have, so this
 * exists to be submitted once and re-read by Google on a schedule.
 *
 * It is deliberately US only. retailPrice already has shipping, duties and
 * the card fee inside it for a US delivery, and the price for other
 * destinations differs. A feed that advertises one price and charges another
 * at checkout is a Merchant Center suspension, so other countries stay out
 * until each has its own feed with its own prices.
 */

/** Merchant Center rejects a title over 150 characters. */
export const MAX_TITLE = 150;
/** And a description over 5000. */
export const MAX_DESCRIPTION = 5000;
/** A feed this size already takes Google a while; beyond it, paginate. */
export const MAX_FEED_ITEMS = 20_000;
/** Google re-reads on its own schedule, so an hour of cache costs nothing. */
export const FEED_CACHE_MS = 60 * 60_000;

export const FEED_COUNTRY = "US";
export const FEED_CURRENCY = "USD";

export interface FeedItem {
    id: string;
    title: string;
    description: string;
    link: string;
    imageLink: string;
    additionalImages: string[];
    price: string;
    salePrice: string | null;
    availability: "in_stock" | "out_of_stock";
    productType: string | null;
}

/** Collapses whitespace and strips tags so a scraped blurb is feed-safe. */
export function cleanText(raw: string | null | undefined, max: number): string {
    return String(raw ?? "")
        .replace(/<[^>]*>/g, " ")
        .replace(/&nbsp;?/gi, " ")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, max)
        .trim();
}

/**
 * Shorten a title to the limit without cutting a word in half.
 *
 * 77 of the catalogue's titles are over Google's 150, and almost all of them
 * are compatibility lists: a charger that names forty laptop models, braiding
 * hair that repeats its own name four times. The front of such a title is the
 * part that identifies the product, so the cut is made at the first clause
 * break inside the limit and otherwise at the last whole word. A hard slice
 * leaves "Flex 5-14" dangling, which reads as a defect rather than a product.
 */
export function shortenTitle(raw: string | null | undefined, max = MAX_TITLE): string {
    const clean = cleanText(raw, 10_000);
    if (clean.length <= max) return clean;

    const window = clean.slice(0, max);
    // A separator the supplier itself used to end the useful part.
    const clause = Math.max(
        window.lastIndexOf(";"),
        window.lastIndexOf(" | "),
        window.lastIndexOf(" - "),
        window.lastIndexOf(" , "),
    );
    if (clause > max * 0.4) return window.slice(0, clause).trim();

    const space = window.lastIndexOf(" ");
    return (space > max * 0.5 ? window.slice(0, space) : window).trim();
}

/** Google wants "12.34 USD", always two decimals. */
export function money(amount: number | string | null | undefined): string {
    const n = Number(amount);
    if (!Number.isFinite(n) || n <= 0) return "";
    return `${n.toFixed(2)} ${FEED_CURRENCY}`;
}

/**
 * A feed row is only useful if a buyer can click it, see a picture and pay
 * the advertised price, so anything missing one of those is dropped rather
 * than sent and rejected.
 */
export function toFeedItem(p: ShopProduct, baseUrl: string): FeedItem | null {
    const price = money(p.retailPrice);
    const title = shortenTitle(p.name);
    const image = p.image || (Array.isArray(p.images) ? p.images[0] : null);
    if (!price || !title || !image) return null;
    if (!/^https?:\/\//i.test(image)) return null;

    // Falling back to the title keeps the row valid: Merchant Center requires
    // a description, and a scraped product often has none.
    const description = cleanText(p.description, MAX_DESCRIPTION) || title;

    return {
        id: p.id,
        title,
        description,
        link: `${baseUrl}${productPath(p.id, p.name)}`,
        // Google is sent the shop's own URL for the picture, the same one the
        // product page shows, so the feed does not name the supplier either.
        imageLink: shopImageUrl(image) || image,
        additionalImages: (Array.isArray(p.images) ? p.images : [])
            .filter((u) => typeof u === "string" && /^https?:\/\//i.test(u) && u !== image)
            .map((u) => shopImageUrl(u) || u)
            .slice(0, 10),
        price,
        salePrice: null,
        availability: p.inStock ? "in_stock" : "out_of_stock",
        productType: p.categoryName ? cleanText(p.categoryName, 750) : null,
    };
}

const CSV_COLUMNS = [
    "id", "title", "description", "link", "image_link", "additional_image_link",
    "availability", "price", "condition", "identifier_exists", "product_type", "shipping",
] as const;

/** RFC 4180: quote everything, double the quotes inside. */
export function csvCell(value: string): string {
    return `"${String(value ?? "").replace(/"/g, '""')}"`;
}

export function buildCsv(items: FeedItem[]): string {
    const rows = [CSV_COLUMNS.join(",")];
    for (const i of items) {
        rows.push([
            i.id, i.title, i.description, i.link, i.imageLink,
            i.additionalImages.join(","), i.availability, i.price,
            "new", "no", i.productType ?? "",
            `${FEED_COUNTRY}:::0.00 ${FEED_CURRENCY}`,
        ].map(csvCell).join(","));
    }
    // Excel and Sheets both read a BOM as UTF-8; without it accented product
    // names arrive mangled and the operator blames the catalogue.
    return `\uFEFF${rows.join("\r\n")}\r\n`;
}

export function buildXml(items: FeedItem[], title: string, link: string): string {
    const parts: string[] = [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<rss version="2.0" xmlns:g="http://base.google.com/ns/1.0">',
        "<channel>",
        `<title>${xmlEscape(title)}</title>`,
        `<link>${xmlEscape(link)}</link>`,
        `<description>${xmlEscape("Products available from VeloDash Shop")}</description>`,
    ];
    for (const i of items) {
        parts.push("<item>");
        parts.push(`<g:id>${xmlEscape(i.id)}</g:id>`);
        parts.push(`<g:title>${xmlEscape(i.title)}</g:title>`);
        parts.push(`<g:description>${xmlEscape(i.description)}</g:description>`);
        parts.push(`<g:link>${xmlEscape(i.link)}</g:link>`);
        parts.push(`<g:image_link>${xmlEscape(i.imageLink)}</g:image_link>`);
        for (const extra of i.additionalImages) {
            parts.push(`<g:additional_image_link>${xmlEscape(extra)}</g:additional_image_link>`);
        }
        parts.push(`<g:availability>${i.availability}</g:availability>`);
        parts.push(`<g:price>${xmlEscape(i.price)}</g:price>`);
        parts.push("<g:condition>new</g:condition>");
        // These are generic goods with no barcode or maker's part number.
        // Saying so is what Google asks for; inventing a brand is not.
        parts.push("<g:identifier_exists>no</g:identifier_exists>");
        if (i.productType) parts.push(`<g:product_type>${xmlEscape(i.productType)}</g:product_type>`);
        parts.push("<g:shipping>");
        parts.push(`<g:country>${FEED_COUNTRY}</g:country>`);
        parts.push(`<g:price>0.00 ${FEED_CURRENCY}</g:price>`);
        parts.push("</g:shipping>");
        parts.push("</item>");
    }
    parts.push("</channel>", "</rss>");
    return parts.join("\n");
}

interface Cached { body: string; builtAt: number; count: number; }

export class ProductFeedService {
    private productRepo = AppDataSource.getRepository(ShopProduct);
    private cache = new Map<string, Cached>();

    /** Everything a buyer could actually complete a purchase for. */
    async items(baseUrl: string): Promise<FeedItem[]> {
        const rows = await this.productRepo
            .createQueryBuilder("p")
            .where("p.isActive = true AND p.isFulfillable = true")
            .orderBy("p.createdAt", "DESC")
            .addOrderBy("p.id", "ASC")
            .take(MAX_FEED_ITEMS)
            .getMany();

        const items: FeedItem[] = [];
        let skipped = 0;
        for (const row of rows) {
            const item = toFeedItem(row, baseUrl);
            if (item) items.push(item);
            else skipped += 1;
        }
        if (skipped) log.info("Products left out of the feed", { skipped, included: items.length });
        return items;
    }

    private async cached(key: string, build: () => Promise<string>, count: () => number) {
        const hit = this.cache.get(key);
        if (hit && Date.now() - hit.builtAt < FEED_CACHE_MS) {
            return { body: hit.body, count: hit.count, cached: true };
        }
        const body = await build();
        const entry = { body, builtAt: Date.now(), count: count() };
        this.cache.set(key, entry);
        return { body, count: entry.count, cached: false };
    }

    async xml(baseUrl: string) {
        const items = await this.items(baseUrl);
        return this.cached(`xml:${baseUrl}`, async () =>
            buildXml(items, "VeloDash Shop", baseUrl), () => items.length);
    }

    async csv(baseUrl: string) {
        const items = await this.items(baseUrl);
        return this.cached(`csv:${baseUrl}`, async () => buildCsv(items), () => items.length);
    }

    /** The newest build time across the two formats, or null if neither is cached. */
    private builtAt(baseUrl: string): string | null {
        const times = [`xml:${baseUrl}`, `csv:${baseUrl}`]
            .map((k) => this.cache.get(k)?.builtAt)
            .filter((t): t is number => typeof t === "number");
        return times.length ? new Date(Math.max(...times)).toISOString() : null;
    }

    async stats(baseUrl: string) {
        const total = await this.productRepo.count({ where: { isActive: true, isFulfillable: true } });
        const items = await this.items(baseUrl);
        const inStock = items.filter((i) => i.availability === "in_stock").length;
        return {
            sellable: total,
            inFeed: items.length,
            excluded: total - items.length,
            inStock,
            outOfStock: items.length - inStock,
            country: FEED_COUNTRY,
            currency: FEED_CURRENCY,
            xmlUrl: `${baseUrl}/feeds/google-shopping.xml`,
            csvUrl: `${baseUrl}/feeds/google-shopping.csv`,
            // When Google would last have been served a fresh file, so a
            // dashboard can say whether a reprice has reached the feed yet.
            builtAt: this.builtAt(baseUrl),
            cacheTtlSeconds: Math.round(FEED_CACHE_MS / 1000),
        };
    }

    clear() { this.cache.clear(); }
}

export const productFeedService = new ProductFeedService();
