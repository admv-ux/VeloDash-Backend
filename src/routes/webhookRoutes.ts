import { Router } from "express";
import rateLimit from "express-rate-limit";
import { CatalogueFeedController } from "../controllers/CatalogueFeedController";

const router = Router();
const feeds = new CatalogueFeedController();

/**
 * Called by Apify when a scrape finishes. Public by necessity: the caller is
 * a machine on someone else's platform, so the per-feed secret in the URL is
 * the authentication.
 *
 * Capped so a loop at the other end, or someone spraying feed ids, cannot
 * make us fetch datasets all day. A real feed fires a handful of times a week.
 */
const webhookLimiter = rateLimit({
    windowMs: 60_000,
    limit: 30,
    standardHeaders: true,
    legacyHeaders: false,
    message: { message: "Too many webhook calls." },
});

/**
 * @openapi
 * /webhooks/apify/catalogue/{id}:
 *   post:
 *     tags: [Shop]
 *     summary: Apify run finished, import the dataset into this store
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *       - { in: query, name: token, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: Handled, with what was imported or why it was not }
 *       404: { description: Unknown feed, or the token did not match }
 */
router.post("/apify/catalogue/:id", webhookLimiter, feeds.webhook);

export default router;
