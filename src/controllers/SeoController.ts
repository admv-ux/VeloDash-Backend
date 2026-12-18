import { Request, Response } from "express";
import { sitemapService } from "../services/shop/sitemap-service";
import { productFeedService } from "../services/shop/product-feed-service";
import { prerenderService } from "../services/shop/prerender-service";
import { createServiceLogger } from "../utils/logger";

const log = createServiceLogger("SeoController");

/** Where the storefront lives. Every sitemap URL is absolute and must match it. */
export function shopBaseUrl(): string {
    return (process.env.SHOP_BASE_URL || "https://shopvelodash.com").replace(/\/+$/, "");
}

export class SeoController {
    /**
     * GET /sitemap.xml
     *
     * Served from the API but reached at https://shopvelodash.com/sitemap.xml,
     * which nginx proxies here. That matters: a Sitemap: line in robots.txt is
     * only honoured when the file sits on the same host as the robots.txt
     * naming it, so serving this at the API hostname would be ignored.
     */
    sitemap = async (_req: Request, res: Response) => {
        try {
            const { xml, urls, cached } = await sitemapService.xml(shopBaseUrl());
            res.setHeader("Content-Type", "application/xml; charset=utf-8");
            // Crawlers re-fetch this often and it changes at the pace of the
            // catalogue, not the request.
            res.setHeader("Cache-Control", "public, max-age=3600");
            res.setHeader("X-Sitemap-Urls", String(urls));
            res.setHeader("X-Sitemap-Cached", cached ? "1" : "0");
            res.send(xml);
        } catch (e) {
            log.error("sitemap failed", { error: (e as Error).message });
            // A 500 here is better than an empty urlset: an empty sitemap
            // tells a crawler the shop has no pages, and it believes it.
            res.status(500).send("Could not build the sitemap");
        }
    };

    /**
     * GET /feeds/google-shopping.xml
     *
     * The Merchant Center feed. Reached at shopvelodash.com/feeds/... through
     * the same nginx proxy as the sitemap, because Google fetches it from the
     * storefront host and the links inside must be on that host too.
     */
    googleFeedXml = async (_req: Request, res: Response) => {
        try {
            const { body, count, cached } = await productFeedService.xml(shopBaseUrl());
            res.setHeader("Content-Type", "application/xml; charset=utf-8");
            res.setHeader("Cache-Control", "public, max-age=3600");
            res.setHeader("X-Feed-Items", String(count));
            res.setHeader("X-Feed-Cached", cached ? "1" : "0");
            res.send(body);
        } catch (e) {
            log.error("google feed xml failed", { error: (e as Error).message });
            // Same reasoning as the sitemap: an empty feed would tell Google
            // to delist everything, so fail loudly instead.
            res.status(500).send("Could not build the product feed");
        }
    };

    /** GET /feeds/google-shopping.csv - the same rows for a manual upload. */
    googleFeedCsv = async (_req: Request, res: Response) => {
        try {
            const { body, count, cached } = await productFeedService.csv(shopBaseUrl());
            res.setHeader("Content-Type", "text/csv; charset=utf-8");
            res.setHeader("Content-Disposition", 'attachment; filename="google-shopping.csv"');
            res.setHeader("Cache-Control", "public, max-age=3600");
            res.setHeader("X-Feed-Items", String(count));
            res.setHeader("X-Feed-Cached", cached ? "1" : "0");
            res.send(body);
        } catch (e) {
            log.error("google feed csv failed", { error: (e as Error).message });
            res.status(500).send("Could not build the product feed");
        }
    };

    /** GET /admin/shop/feed - feed health for the dashboard. */
    feedStats = async (_req: Request, res: Response) => {
        try {
            res.json(await productFeedService.stats(shopBaseUrl()));
        } catch (e) {
            log.error("feed stats failed", { error: (e as Error).message });
            res.status(500).json({ message: "Could not read the product feed" });
        }
    };

    /** POST /admin/shop/feed/rebuild - drop the cache after an import. */
    feedRebuild = async (_req: Request, res: Response) => {
        try {
            productFeedService.clear();
            res.json({ message: "Product feed rebuilt", ...(await productFeedService.stats(shopBaseUrl())) });
        } catch (e) {
            log.error("feed rebuild failed", { error: (e as Error).message });
            res.status(500).json({ message: "Could not rebuild the product feed" });
        }
    };

    /**
     * GET /render/<storefront path>
     *
     * The storefront page with its head tags already filled in. nginx sends
     * the indexable routes here and falls back to the static file if this is
     * unavailable, so the worst case is the behaviour the shop had before.
     *
     * Never cached at the edge for long: a price or a stock state in the head
     * has to match the page, and ten minutes of a wrong price in a link
     * preview is cheaper than an hour of it.
     */
    page = async (req: Request, res: Response) => {
        // Mounted at /render/*, so the storefront path is whatever follows.
        const path = `/${String((req.params as Record<string, string>)[0] || "").replace(/^\/+/, "")}`;
        try {
            const query: Record<string, string | undefined> = {};
            for (const [k, v] of Object.entries(req.query)) {
                if (typeof v === "string") query[k] = v;
            }
            const result = await prerenderService.render(path, query, shopBaseUrl());
            if (!result) {
                // Not a route this service knows. 404 lets nginx hand it back
                // to the static site rather than invent a page for it.
                res.status(404).send("Not a rendered route");
                return;
            }
            res.setHeader("Content-Type", "text/html; charset=utf-8");
            res.setHeader("Cache-Control", "public, max-age=300");
            res.status(result.status).send(result.html);
        } catch (e) {
            log.error("prerender failed", { path, error: (e as Error).message });
            // 502 is the signal nginx is configured to fall back on.
            res.status(502).send("Could not render the page");
        }
    };

    /** POST /admin/shop/prerender/refresh - pick up a new storefront build. */
    refreshShell = async (_req: Request, res: Response) => {
        prerenderService.clearCache();
        res.json({ message: "The storefront shell will be fetched again on the next request" });
    };

    /** GET /admin/shop/sitemap - what the dashboard shows. */
    stats = async (_req: Request, res: Response) => {
        try {
            const stats = await sitemapService.stats();
            res.json({ ...stats, sitemapUrl: `${shopBaseUrl()}/sitemap.xml`, robotsUrl: `${shopBaseUrl()}/robots.txt` });
        } catch (e) {
            log.error("sitemap stats failed", { error: (e as Error).message });
            res.status(500).json({ message: "Could not read the sitemap" });
        }
    };

    /** POST /admin/shop/sitemap/rebuild - drop the cache after a catalogue change. */
    rebuild = async (_req: Request, res: Response) => {
        try {
            sitemapService.clearCache();
            const { urls, builtAt } = await sitemapService.xml(shopBaseUrl());
            res.json({ message: "Sitemap rebuilt", urls, builtAt });
        } catch (e) {
            log.error("sitemap rebuild failed", { error: (e as Error).message });
            res.status(500).json({ message: "Could not rebuild the sitemap" });
        }
    };
}
