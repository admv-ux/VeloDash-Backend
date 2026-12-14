import { Router } from "express";
import rateLimit from "express-rate-limit";
import { IdentityController } from "../controllers/IdentityController";
import { apiKeyMiddleware } from "../middleware/api-key-middleware";
import { requireRole } from "../middleware/role-middleware";

const router = Router();
const identityController = new IdentityController();

/**
 * Starting a verification costs real money, so the ceiling is deliberately
 * low: a person verifies once, twice if the first document is rejected.
 * Anything beyond that in an hour is a loop or an abuser, not a user.
 */
const sessionLimiter = rateLimit({
    windowMs: 60 * 60 * 1000,
    limit: 5,
    standardHeaders: true,
    legacyHeaders: false,
    message: { message: "Too many verification attempts. Please try again later." },
});

/** Reading status is cheap, but it should not be a free database scan either. */
const statusLimiter = rateLimit({
    windowMs: 60 * 1000,
    limit: 30,
    standardHeaders: true,
    legacyHeaders: false,
});

/**
 * @openapi
 * /identity/webhook:
 *   post:
 *     tags: [Identity]
 *     summary: Stripe Identity webhook
 *     description: |
 *       Called by Stripe when an identity verification session status changes.
 *       Verified by `stripe-signature` header.
 *     security: []
 *     responses:
 *       200:
 *         description: Webhook acknowledged
 */
router.post("/webhook", identityController.handleWebhook);

// Protected routes (requires API key at least)
router.use(apiKeyMiddleware);

/**
 * @openapi
 * /auth/identity-session:
 *   post:
 *     tags: [Identity]
 *     summary: Create verification session
 *     description: Creates a Stripe Identity Verification session and returns the client secret and ephemeral key for the mobile SDK.
 *     security:
 *       - ApiKeyAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               phoneNumber:
 *                 type: string
 *                 example: "+233501234567"
 *     responses:
 *       201:
 *         description: Session created
 *         content:
 *           application/json:
 *             example:
 *               id: "vs_XXXXX"
 *               clientSecret: "vsc_XXXXX"
 *               ephemeralKeySecret: "vsek_XXXXX"
 *       403:
 *         description: Unauthorized
 */
// Typically drivers and merchants need this.
router.post("/identity-session", sessionLimiter, requireRole(["driver", "merchant", "buyer"]), identityController.createSession);

/**
 * @openapi
 * /auth/identity-status:
 *   get:
 *     tags: [Identity]
 *     summary: Current Stripe Identity verification status for the logged-in user
 *     security:
 *       - ApiKeyAuth: []
 *     responses:
 *       200:
 *         description: Status (unverified | pending | verified | failed) + updatedAt
 */
router.get("/identity-status", statusLimiter, requireRole(["driver", "merchant", "buyer"]), identityController.getStatus);

export default router;
