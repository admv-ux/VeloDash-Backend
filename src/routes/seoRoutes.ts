import { Router } from "express";
import { SeoController } from "../controllers/SeoController";

const router = Router();
const seo = new SeoController();

/**
 * Crawler-facing, so no API key and no auth: a search engine never signs in.
 * Mounted at the root rather than under /api/v1 because nginx proxies
 * shopvelodash.com/sitemap.xml straight through to this path.
 */

/**
 * @openapi
 * /sitemap.xml:
 *   get:
 *     tags: [Shop]
 *     summary: The storefront sitemap, built from the live catalogue
 *     responses:
 *       200: { description: A sitemaps.org urlset }
 */
router.get("/sitemap.xml", seo.sitemap);

/**
 * @openapi
 * /feeds/google-shopping.xml:
 *   get:
 *     tags: [Shop]
 *     summary: Google Merchant Center product feed (US)
 *     responses:
 *       200: { description: An RSS 2.0 feed in the Google base namespace }
 */
router.get("/feeds/google-shopping.xml", seo.googleFeedXml);

/**
 * @openapi
 * /feeds/google-shopping.csv:
 *   get:
 *     tags: [Shop]
 *     summary: The same feed as a spreadsheet, for a manual upload
 *     responses:
 *       200: { description: A UTF-8 CSV }
 */
router.get("/feeds/google-shopping.csv", seo.googleFeedCsv);

/**
 * The storefront's own pages, with the head tags filled in before the HTML
 * leaves the server. nginx proxies the indexable routes to /render<path>.
 *
 * Last, so it can never shadow the sitemap or the feeds above it.
 */
router.get("/render/*", seo.page);

export default router;
