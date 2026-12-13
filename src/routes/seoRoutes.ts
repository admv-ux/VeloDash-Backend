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

export default router;
