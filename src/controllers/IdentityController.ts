import { Request, Response } from "express";
import { AuthRequest } from "../middleware/role-middleware";
import {
    IdentityError,
    IdentityVerificationService,
} from "../services/identity/identity-verification-service";
import { AppDataSource } from "../db/data-source";
import { User } from "../models/user";
import { Identification } from "../models/identification";
import { createServiceLogger } from "../utils/logger";

const log = createServiceLogger("IdentityController");

export class IdentityController {
    private identityService = new IdentityVerificationService();

    /**
     * POST /auth/identity-session
     * Create a new verification session for the current user
     */
    createSession = async (req: AuthRequest, res: Response) => {
        try {
            const userId = (req as any).user?.id || req.body.userId; // userId from body if internal or superadmin

            if (!userId) {
                return res.status(401).json({ message: "UserId required" });
            }

            const result = await this.identityService.createVerificationSession(userId);
            return res.status(201).json(result);
        } catch (error) {
            // Expected failures get a meaningful status and a message the app
            // can show, instead of every one surfacing as "Internal server error".
            if (error instanceof IdentityError) {
                switch (error.code) {
                    case "user_not_found":
                        log.warn("Identity session requested for unknown user", {
                            message: error.message,
                        });
                        return res.status(404).json({ message: "User not found" });
                    case "not_configured":
                        log.error("Identity verification is not configured", {
                            message: error.message,
                        });
                        return res.status(503).json({
                            message:
                                "Identity verification is temporarily unavailable. Please try again later.",
                        });
                    case "provider_error":
                        // Already logged with full Stripe context by the service.
                        return res.status(502).json({
                            message:
                                "Identity verification is temporarily unavailable. Please try again later.",
                        });
                    case "disabled":
                    case "not_required":
                        // Not an error the user caused, and not worth an error
                        // log: it is the configured state of the platform.
                        return res.status(409).json({
                            message: "Identity verification is not required at the moment.",
                            code: error.code,
                        });
                    case "already_verified":
                        return res.status(409).json({
                            message: "You are already verified.",
                            code: error.code,
                        });
                    case "daily_cap":
                        // Logged as an error by the service: hitting the cap
                        // means either real demand or something looping.
                        return res.status(429).json({
                            message:
                                "Verification is busy right now. Please try again tomorrow.",
                            code: error.code,
                        });
                }
            }

            log.error("Error creating identity session", {
                error: (error as Error).message,
                stack: (error as Error).stack,
            });
            return res.status(500).json({ message: "Internal server error" });
        }
    };

    /**
     * POST /identity/webhook
     * Handle Stripe Webhooks for identity verification
     */
    handleWebhook = async (req: Request, res: Response) => {
        try {
            const signature = req.headers["stripe-signature"] as string;

            if (!signature) {
                log.warn("Missing stripe-signature in webhook");
                return res.status(400).json({ message: "Missing stripe-signature" });
            }

            const payload = req.body instanceof Buffer ? req.body.toString("utf8") : req.body;
            await this.identityService.handleWebhook(payload, signature);

            return res.status(200).json({ received: true });
        } catch (error) {
            log.error("Stripe Identity webhook handling failed", { error: (error as Error).message });
            // Respond 200 even on error to stop Stripe from retrying to some extent,
            // or 4xx/5xx for real errors based on signature verification.
            return res.status(200).json({ received: true, error: (error as Error).message });
        }
    };

    /**
     * GET /admin/identity
     * The switch and what it is costing, for the dashboard.
     */
    adminGet = async (_req: AuthRequest, res: Response) => {
        try {
            const [policy, usage] = await Promise.all([
                this.identityService.policy(),
                this.identityService.usage(),
            ]);
            return res.json({ policy, usage });
        } catch (error) {
            log.error("Error reading identity policy", { error: (error as Error).message });
            return res.status(500).json({ message: "Internal server error" });
        }
    };

    /**
     * PUT /admin/identity
     * Turn verification on or off, choose who it applies to, set the ceiling.
     */
    adminSet = async (req: AuthRequest, res: Response) => {
        try {
            const { enabled, roles, dailyCap } = req.body ?? {};
            if (enabled === undefined && roles === undefined && dailyCap === undefined) {
                return res.status(400).json({ message: "Nothing to change" });
            }
            const policy = await this.identityService.setPolicy({ enabled, roles, dailyCap });
            log.warn("Identity policy changed by admin", { adminId: req.user?.id, policy });
            return res.json({ message: "Identity verification updated", policy });
        } catch (error) {
            // Role and cap validation failures are the caller's fault, not ours.
            return res.status(400).json({ message: (error as Error).message });
        }
    };

    /**
     * GET /auth/identity-status
     * Get current identity status for the logged in user (any role).
     */
    getStatus = async (req: AuthRequest, res: Response) => {
        try {
            const userId = (req as any).user?.id;
            if (!userId) return res.status(401).json({ message: "UserId required" });

            // When the switch is off there is nothing for the client to do,
            // so say so plainly instead of reporting everyone "unverified"
            // and leaving a Verify button that can only fail.
            const policy = await this.identityService.policy();
            if (!policy.enabled) {
                return res.json({ status: "not_required", updatedAt: null });
            }

            const user = await AppDataSource.getRepository(User).findOne({
                where: { id: userId },
                relations: ["driverProfile", "merchantProfile", "buyerProfile"],
            });
            const identificationId = user?.driverProfile?.identificationId
                || user?.merchantProfile?.identificationId
                || user?.buyerProfile?.identificationId;
            if (!identificationId) return res.json({ status: "unverified" });

            const identification = await AppDataSource.getRepository(Identification).findOne({
                where: { id: identificationId },
            });
            return res.json({
                status: identification?.status ?? "unverified",
                updatedAt: identification?.updatedAt ?? null,
            });
        } catch (error) {
            log.error("Error getting identity status", { error: (error as Error).message });
            return res.status(500).json({ message: "Internal server error" });
        }
    };
}
