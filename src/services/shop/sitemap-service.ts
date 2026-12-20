import { AppDataSource } from "../../db/data-source";
import { ShopProduct } from "../../models/shop-product";
import { ShopCategory } from "../../models/shop-category";
import { createServiceLogger } from "../../utils/logger";

const log = createServiceLogger("SitemapService");

/**
 * The storefront's sitemap, built from the catalogue we actually sell.
 *
 * Search engines are the cheapest traffic the shop will ever get, and they
 * only find a page they are told about: the storefront is a single-page app,
 * so there is no set of files on disk for a crawler to walk. This builds the
 * list from the same gate the shop itself uses, isActive AND isFulfillable,
 * so we never invite a crawler to a product that cannot be bought.
 */

export interface SitemapEntry {
    loc: string;
    lastmod?: string | null;
    changefreq?: "daily" | "weekly" | "monthly";
    priority?: string;
}

/**
 * One sitemap file may hold 50,000 URLs. We are far under that, but a scrape
 * that lands 60,000 products should truncate loudly rather than emit a file
 * every crawler silently rejects.
 */
export const MAX_SITEMAP_URLS = 50_000;

/** How long a built sitemap is served before the catalogue is read again. */
export const SITEMAP_CACHE_MS = 10 * 60_000;

/** The five characters that cannot appear raw in XML. */
export function xmlEscape(value: string): string {
    return value
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&apos;");
}

/**
 * A product name as a URL word. Words in a URL are a small ranking signal and
 * a large readability one: /product/<uuid>/kitchen-scale tells a shopper what
 * a pasted link leads to, where the bare uuid tells them nothing.
 */
export function slugify(name: string): string {
    return (name || "")
        .normalize("NFKD")
        // Strip combining marks so "Café" slugs as "cafe", not "caf".
        .replace(/[̀-ͯ]/g, "")
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 70)
        // The slice can land mid-word and leave a trailing dash.
        .replace(/-+$/g, "");
}

/** Where a product lives on the storefront. The slug is decoration; the id routes. */
export function productPath(id: string, name: string): string {
    const slug = slugify(name);
    return slug ? `/product/${id}/${slug}` : `/product/${id}`;
}

/** Sitemaps take W3C datetime; a plain date is the valid short form. */
function lastmodOf(value: Date | string | null | undefined): string | null {
    if (!value) return null;
    const d = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(d.getTime())) return null;
    return d.toISOString().slice(0, 10);
}

export function buildSitemapXml(entries: SitemapEntry[]): string {
    const urls = entries
        .map((e) => {
            const parts = [`    <loc>${xmlEscape(e.loc)}</loc>`];
            if (e.lastmod) parts.push(`    <lastmod>${e.lastmod}</lastmod>`);
            if (e.changefreq) parts.push(`    <changefreq>${e.changefreq}</changefreq>`);
            if (e.priority) parts.push(`    <priority>${e.priority}</priority>`);
            return `  <url>\n${parts.join("\n")}\n  </url>`;
        })
        .join("\n");
    return (
        '<?xml version="1.0" encoding="UTF-8"?>\n' +
        '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
        `${urls}${urls ? "\n" : ""}` +
        "</urlset>\n"
    );
}

/**
 * Pages that exist whatever the catalogue holds.
 *
 * /cart and /order/<id> are deliberately absent. An order id is the only
 * thing standing between a stranger and someone's delivery address, so it
 * must never appear in a file we hand to a crawler.
 */
export const STATIC_PATHS: SitemapEntry[] = [
    { loc: "/", changefreq: "daily", priority: "1.0" },
    { loc: "/browse", changefreq: "daily", priority: "0.9" },
    // The other marketplace. Weekly because the covered areas move as
    // drivers join, and the page names them.
    { loc: "/same-day", changefreq: "weekly", priority: "0.8" },
    { loc: "/shipping", changefreq: "monthly", priority: "0.5" },
    { loc: "/sell", changefreq: "monthly", priority: "0.5" },
];

export class SitemapService {
    private productRepo = AppDataSource.getRepository(ShopProduct);
    private categoryRepo = AppDataSource.getRepository(ShopCategory);

    private cache: { xml: string; builtAt: number; urls: number; base: string } | null = null;

    /** Drop the cached file so the next request rebuilds from the catalogue. */
    clearCache(): void {
        this.cache = null;
    }

    /** Every URL the shop wants found, newest products first. */
    async entries(baseUrl: string): Promise<SitemapEntry[]> {
        const base = baseUrl.replace(/\/+$/, "");
        const entries: SitemapEntry[] = STATIC_PATHS.map((e) => ({
            ...e,
            loc: `${base}${e.loc}`,
        }));

        // Only categories the shop will actually render a filter for. A
        // category with nothing in it is a crawl of an empty grid.
        const categories: ShopCategory[] = await this.categoryRepo.find({
            where: { isCarried: true },
            order: { name: "ASC" },
        });
        for (const c of categories) {
            entries.push({
                loc: `${base}/browse?categoryId=${c.zendropCategoryId}`,
                lastmod: lastmodOf(c.updatedAt),
                changefreq: "weekly",
                priority: "0.7",
            });
        }

        // Newest first, so if the cap ever bites it drops the tail rather
        // than whatever Postgres happened to return last.
        const products: Array<Pick<ShopProduct, "id" | "name" | "updatedAt">> = await this.productRepo
            .createQueryBuilder("p")
            .select(["p.id", "p.name", "p.updatedAt"])
            .where("p.isActive = true AND p.isFulfillable = true")
            .orderBy("p.createdAt", "DESC")
            .addOrderBy("p.id", "ASC")
            .take(MAX_SITEMAP_URLS)
            .getMany();

        for (const p of products) {
            entries.push({
                loc: `${base}${productPath(p.id, p.name)}`,
                lastmod: lastmodOf(p.updatedAt),
                changefreq: "weekly",
                priority: "0.8",
            });
        }

        if (entries.length > MAX_SITEMAP_URLS) {
            log.warn("Sitemap truncated at the per-file URL limit", {
                wanted: entries.length,
                limit: MAX_SITEMAP_URLS,
            });
            return entries.slice(0, MAX_SITEMAP_URLS);
        }
        return entries;
    }

    /**
     * The sitemap as served. Cached: a crawler can ask for this far more
     * often than the catalogue changes, and each build reads every live
     * product.
     */
    async xml(baseUrl: string): Promise<{ xml: string; urls: number; builtAt: Date; cached: boolean }> {
        const base = baseUrl.replace(/\/+$/, "");
        const fresh =
            this.cache &&
            this.cache.base === base &&
            Date.now() - this.cache.builtAt < SITEMAP_CACHE_MS;
        if (fresh && this.cache) {
            return {
                xml: this.cache.xml,
                urls: this.cache.urls,
                builtAt: new Date(this.cache.builtAt),
                cached: true,
            };
        }

        const entries = await this.entries(base);
        const xml = buildSitemapXml(entries);
        this.cache = { xml, builtAt: Date.now(), urls: entries.length, base };
        return { xml, urls: entries.length, builtAt: new Date(this.cache.builtAt), cached: false };
    }

    /** What the admin dashboard shows about the sitemap, without building it. */
    async stats(): Promise<{
        products: number;
        categories: number;
        urls: number;
        builtAt: string | null;
        cacheTtlSeconds: number;
    }> {
        const products = await this.productRepo
            .createQueryBuilder("p")
            .where("p.isActive = true AND p.isFulfillable = true")
            .getCount();
        const categories = (
            await this.categoryRepo.find({ where: { isCarried: true } })
        ).length;
        return {
            products: Math.min(products, MAX_SITEMAP_URLS),
            categories,
            urls: Math.min(STATIC_PATHS.length + categories + products, MAX_SITEMAP_URLS),
            builtAt: this.cache ? new Date(this.cache.builtAt).toISOString() : null,
            cacheTtlSeconds: SITEMAP_CACHE_MS / 1000,
        };
    }
}

export const sitemapService = new SitemapService();
