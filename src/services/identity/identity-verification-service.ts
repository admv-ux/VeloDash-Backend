import Stripe from "stripe";
import { AppDataSource } from "../../db/data-source";
import { Identification, IdentificationStatus } from "../../models/identification";
import { User } from "../../models/user";
import { DriverProfile, DriverVerificationStatus } from "../../models/driver-profile";
import { MerchantProfile } from "../../models/merchant-profile";
import { BuyerProfile } from "../../models/buyer-profile";
import { PlatformSettings } from "../../models/platform-settings";
import {
    STRIPE_IDENTITY_API_VERSION,
    STRIPE_IDENTITY_WEBHOOK_SECRET,
} from "../../config/stripe";
import { createServiceLogger } from "../../utils/logger";

const log = createServiceLogger("IdentityVerificationService");

/** One global row governs the switch, as the concierge contact does. */
export const POLICY_SETTINGS_COUNTRY = "DEFAULT";

/** Who verifies when it is on. Buyers are deliberately not here. */
export const DEFAULT_VERIFY_ROLES = "driver,merchant";

/** Verifications per day across the whole platform. */
export const DEFAULT_DAILY_CAP = 50;

/**
 * What Stripe bills per completed verification: a document check plus an
 * ID-number check, because options.document.require_id_number is set. Used
 * only to show an operator what a month is costing, never to charge anyone.
 */
export const DOCUMENT_CHECK_USD = 1.5;
export const ID_NUMBER_CHECK_USD = 0.5;
export const COST_PER_VERIFICATION_USD = DOCUMENT_CHECK_USD + ID_NUMBER_CHECK_USD;

/** Error kinds the controller maps onto HTTP status codes. */
export type IdentityErrorCode =
    | "not_configured"
    | "user_not_found"
    | "provider_error"
    | "disabled"
    | "not_required"
    | "already_verified"
    | "daily_cap";

export class IdentityError extends Error {
    constructor(
        public readonly code: IdentityErrorCode,
        message: string,
        public readonly cause?: unknown,
    ) {
        super(message);
        this.name = "IdentityError";
    }
}

/**
 * Pulls the fields that actually explain a Stripe failure out of the error.
 * Logging only error.message was why identity failures were undiagnosable:
 * Stripe puts the actionable part in type/code/statusCode/requestId.
 */
function describeStripeError(error: unknown): Record<string, unknown> {
    const e = error as Partial<Stripe.errors.StripeError> & { message?: string };
    return {
        message: e?.message,
        type: e?.type,
        code: e?.code,
        statusCode: e?.statusCode,
        requestId: e?.requestId,
        param: (e as any)?.param,
        docUrl: (e as any)?.doc_url,
    };
}

export class IdentityVerificationService {
    private stripe: Stripe | null;

    constructor() {
        // Only build the client when a key is present so a missing key cannot
        // break the service (or any controller that constructs it).
        const key = process.env.STRIPE_SECRET_KEY;
        this.stripe = key ? new Stripe(key, { apiVersion: STRIPE_IDENTITY_API_VERSION as any }) : null;
    }

    private requireStripe(): Stripe {
        if (!this.stripe) {
            throw new IdentityError(
                "not_configured",
                "Identity verification is not configured (STRIPE_SECRET_KEY is not set)",
            );
        }
        return this.stripe;
    }

    /**
     * The global switch and its guard rails. Read from the DEFAULT settings
     * row so one toggle governs every country at once; an operator turning
     * this off should not have to remember ten rows.
     */
    async policy(): Promise<{ enabled: boolean; roles: string[]; dailyCap: number }> {
        const settings = await AppDataSource.getRepository(PlatformSettings).findOne({
            where: { country: POLICY_SETTINGS_COUNTRY },
        });
        return {
            // Absent row means off. The expensive default is never the implicit one.
            enabled: settings?.identityVerificationEnabled ?? false,
            roles: (settings?.identityVerificationRoles ?? DEFAULT_VERIFY_ROLES)
                .split(",")
                .map((r) => r.trim().toLowerCase())
                .filter(Boolean),
            dailyCap: settings?.identityVerificationDailyCap ?? DEFAULT_DAILY_CAP,
        };
    }

    /** Verifications started since midnight UTC, counted at the source. */
    private async startedToday(): Promise<number> {
        const midnight = new Date();
        midnight.setUTCHours(0, 0, 0, 0);
        const page = await this.requireStripe().identity.verificationSessions.list({
            created: { gte: Math.floor(midnight.getTime() / 1000) },
            limit: 100,
        });
        return page.data.length;
    }

    /**
     * Create (or hand back) a verification session for a user.
     *
     * Every call used to mint a new billable session. 132 of November 2026's
     * sessions were for users already verified and 118 landed within ten
     * minutes of the same user's last one, so the guards below are the whole
     * difference between a $516 month and a $0 one.
     */
    async createVerificationSession(userId: string) {
        log.info("Creating verification session", { userId });

        const userRepository = AppDataSource.getRepository(User);
        const user = await userRepository.findOne({
            where: { id: userId },
            // buyerProfile is loaded too: buyers can verify, and without it the
            // existing Identification was never found and never linked back.
            // userRoles decides whether this user is asked to verify at all.
            relations: ["driverProfile", "merchantProfile", "buyerProfile", "userRoles", "userRoles.role"],
        });

        if (!user) {
            throw new IdentityError("user_not_found", "User not found");
        }

        // 0. The switch, before anything that can cost money.
        const policy = await this.policy();
        if (!policy.enabled) {
            throw new IdentityError("disabled", "Identity verification is switched off");
        }

        const userRoles = (user.userRoles || [])
            .map((ur) => ur.role?.name)
            .filter(Boolean)
            .map((n) => String(n).toLowerCase());
        if (policy.roles.length && !userRoles.some((r) => policy.roles.includes(r))) {
            throw new IdentityError(
                "not_required",
                `No role held by this user requires verification (has: ${userRoles.join(", ") || "none"})`,
            );
        }

        // 1. Reuse an Identification already attached to any of this user's
        //    profiles so retrying does not orphan rows.
        const identificationRepository = AppDataSource.getRepository(Identification);

        const identificationId =
            user.driverProfile?.identificationId ||
            user.merchantProfile?.identificationId ||
            user.buyerProfile?.identificationId;
        let identification = identificationId
            ? await identificationRepository.findOne({ where: { id: identificationId } })
            : null;

        // 2. Someone already verified has nothing left to pay for.
        if (identification?.status === IdentificationStatus.VERIFIED) {
            throw new IdentityError("already_verified", "This user is already verified");
        }

        const stripe = this.requireStripe();

        // 3. An unfinished session is reusable. Handing the same one back
        //    turns a double-tap into a free retry instead of a second bill.
        if (identification?.stripeVerificationSessionId) {
            const reused = await this.reusableSession(identification.stripeVerificationSessionId);
            if (reused) {
                log.info("Reusing open verification session", { userId, sessionId: reused.id });
                const key = await this.ephemeralKeyFor(reused.id, userId);
                return { id: reused.id, clientSecret: reused.client_secret, ephemeralKeySecret: key };
            }
        }

        // 4. Spend ceiling. A runaway caller stops here, not at the invoice.
        const today = await this.startedToday();
        if (today >= policy.dailyCap) {
            log.error("Identity verification daily cap reached", { userId, today, cap: policy.dailyCap });
            throw new IdentityError(
                "daily_cap",
                `Daily verification cap of ${policy.dailyCap} reached (${today} started today)`,
            );
        }

        // 5. Create the VerificationSession in Stripe.
        let session: Stripe.Identity.VerificationSession;
        try {
            session = await stripe.identity.verificationSessions.create({
                type: "document",
                options: {
                    document: {
                        require_id_number: true,
                        require_live_capture: false,
                        require_matching_selfie: true,
                    },
                } as any,
                metadata: {
                    userId: user.id,
                    role: user.activeRole || "unknown",
                },
            });
        } catch (error) {
            log.error("Stripe verificationSessions.create failed", {
                userId,
                apiVersion: STRIPE_IDENTITY_API_VERSION,
                ...describeStripeError(error),
            });
            throw new IdentityError(
                "provider_error",
                "Could not start identity verification with the provider",
                error,
            );
        }

        // 6. Store the session id against our record.
        if (!identification) {
            identification = new Identification();
            identification.type = "Stripe Identity";
            // idNumber is UNIQUE; the session id keeps it collision-free until
            // the real document number arrives from the verification report.
            identification.idNumber = `STRIPE_${session.id}`;
            identification.issuingCountry = user.country || "GHA";
            identification.frontUrl = "pending";
        }
        identification.status = IdentificationStatus.PENDING;
        identification.stripeVerificationSessionId = session.id;
        await identificationRepository.save(identification);

        // 7. Link the record to whichever profiles this user has. Previously
        //    only the driver profile was written back, so merchants and buyers
        //    stayed "unverified" forever and every attempt created a new row.
        await this.linkIdentificationToProfiles(user, identification.id);

        // 8. Ephemeral key for the mobile SDK.
        const ephemeralKeySecret = await this.ephemeralKeyFor(session.id, userId);

        log.info("Verification session created", { userId, sessionId: session.id, startedToday: today + 1 });

        return {
            id: session.id,
            clientSecret: session.client_secret,
            ephemeralKeySecret,
        };
    }

    /**
     * The session behind this id when it can still be finished, else null.
     * A Stripe lookup that fails must not block a retry, so it degrades to
     * "not reusable" rather than throwing.
     */
    private async reusableSession(
        sessionId: string,
    ): Promise<Stripe.Identity.VerificationSession | null> {
        try {
            const session = await this.requireStripe().identity.verificationSessions.retrieve(sessionId);
            const open = session.status === "requires_input" && !!session.client_secret;
            return open ? session : null;
        } catch (error) {
            log.warn("Could not retrieve existing verification session", {
                sessionId,
                ...describeStripeError(error),
            });
            return null;
        }
    }

    private async ephemeralKeyFor(sessionId: string, userId: string): Promise<string> {
        try {
            const key = await this.requireStripe().ephemeralKeys.create(
                { verification_session: sessionId },
                { apiVersion: STRIPE_IDENTITY_API_VERSION as any },
            );
            return key.secret as string;
        } catch (error) {
            log.error("Stripe ephemeralKeys.create failed", {
                userId,
                sessionId,
                identityApiVersion: STRIPE_IDENTITY_API_VERSION,
                ...describeStripeError(error),
            });
            throw new IdentityError(
                "provider_error",
                "Could not prepare the identity verification session",
                error,
            );
        }
    }

    /**
     * Point every profile this user has at the Identification record, so the
     * status lookup resolves regardless of which role they verified under.
     */
    private async linkIdentificationToProfiles(user: User, identificationId: string) {
        if (user.driverProfile && user.driverProfile.identificationId !== identificationId) {
            user.driverProfile.identificationId = identificationId;
            await AppDataSource.getRepository(DriverProfile).save(user.driverProfile);
        }
        if (user.merchantProfile && user.merchantProfile.identificationId !== identificationId) {
            user.merchantProfile.identificationId = identificationId;
            await AppDataSource.getRepository(MerchantProfile).save(user.merchantProfile);
        }
        if (user.buyerProfile && user.buyerProfile.identificationId !== identificationId) {
            user.buyerProfile.identificationId = identificationId;
            await AppDataSource.getRepository(BuyerProfile).save(user.buyerProfile);
        }
    }

    /**
     * Handle Stripe webhooks for identity verification.
     */
    async handleWebhook(payload: string, signature: string) {
        let event: Stripe.Event;

        try {
            event = this.requireStripe().webhooks.constructEvent(
                payload,
                signature,
                STRIPE_IDENTITY_WEBHOOK_SECRET,
            );
        } catch (err) {
            log.error("Webhook signature verification failed", {
                hasSecret: Boolean(STRIPE_IDENTITY_WEBHOOK_SECRET),
                ...describeStripeError(err),
            });
            throw new Error(`Webhook Error: ${(err as Error).message}`);
        }

        log.info("Handling Stripe Webhook", { type: event.type });

        const session = event.data.object as Stripe.Identity.VerificationSession;
        const userId = session.metadata?.userId;

        if (!userId) {
            log.warn("Webhook session missing userId in metadata", { sessionId: session.id });
            return;
        }

        const identificationRepository = AppDataSource.getRepository(Identification);
        const identification = await identificationRepository.findOne({
            where: { stripeVerificationSessionId: session.id },
        });

        if (!identification) {
            log.error("Identification record not found for session", { sessionId: session.id });
            return;
        }

        switch (event.type as string) {
            case "identity.verification_session.verified":
                await this.handleVerified(identification, session, userId);
                break;
            case "identity.verification_session.requires_input":
                log.info("Verification requires input", { userId, sessionId: session.id });
                identification.status = IdentificationStatus.PENDING;
                await identificationRepository.save(identification);
                break;
            case "identity.verification_session.canceled":
            case "identity.verification_session.failed":
                log.warn("Verification failed or canceled", { userId, sessionId: session.id });
                identification.status = IdentificationStatus.REJECTED;
                await identificationRepository.save(identification);
                break;
        }
    }

    private async handleVerified(
        identification: Identification,
        session: Stripe.Identity.VerificationSession,
        userId: string,
    ) {
        log.info("Identity verified successfully", { userId, sessionId: session.id });

        identification.status = IdentificationStatus.VERIFIED;
        identification.stripeVerificationReportId = session.last_verification_report as string;

        // Enrich from the verification report when one is available. A failure
        // here must not lose the VERIFIED status, so it is best-effort.
        if (session.last_verification_report) {
            try {
                const report = await this.requireStripe().identity.verificationReports.retrieve(
                    session.last_verification_report as string,
                );
                if (report.document) {
                    // idNumber is UNIQUE across identifications, so only adopt
                    // the real document number when nothing else holds it.
                    const documentNumber = report.document.number;
                    if (
                        documentNumber &&
                        (await this.isIdNumberFree(documentNumber, identification.id))
                    ) {
                        identification.idNumber = documentNumber;
                    }
                    identification.issuingCountry =
                        (report.document as any).issuance?.country || identification.issuingCountry;
                    identification.type = report.document.type || identification.type;
                }
            } catch (error) {
                log.warn("Could not enrich identification from verification report", {
                    userId,
                    reportId: session.last_verification_report,
                    ...describeStripeError(error),
                });
            }
        }

        await AppDataSource.getRepository(Identification).save(identification);

        const driverRepository = AppDataSource.getRepository(DriverProfile);
        const driverProfile = await driverRepository.findOne({ where: { userId } });

        if (driverProfile && driverProfile.status === DriverVerificationStatus.PENDING) {
            // Identity is verified; the driver still goes through final review.
            log.info("Driver profile ready for final review (identity verified)", { userId });
        }
    }

    /** Change the switch. Returns the policy as it now stands. */
    async setPolicy(input: {
        enabled?: boolean;
        roles?: string[] | string;
        dailyCap?: number;
    }): Promise<{ enabled: boolean; roles: string[]; dailyCap: number }> {
        const repo = AppDataSource.getRepository(PlatformSettings);
        let settings = await repo.findOne({ where: { country: POLICY_SETTINGS_COUNTRY } });
        if (!settings) {
            settings = repo.create({
                country: POLICY_SETTINGS_COUNTRY,
            } as Partial<PlatformSettings>) as PlatformSettings;
        }

        if (input.enabled !== undefined) {
            settings.identityVerificationEnabled = Boolean(input.enabled);
        }

        if (input.roles !== undefined) {
            const list = (Array.isArray(input.roles) ? input.roles : String(input.roles).split(","))
                .map((r) => String(r).trim().toLowerCase())
                .filter(Boolean);
            const allowed = ["driver", "merchant", "buyer"];
            const bad = list.filter((r) => !allowed.includes(r));
            if (bad.length) {
                throw new Error(`Unknown role(s): ${bad.join(", ")}`);
            }
            settings.identityVerificationRoles = list.join(",");
        }

        if (input.dailyCap !== undefined) {
            const cap = Number(input.dailyCap);
            if (!Number.isFinite(cap) || cap < 0 || cap > 10000) {
                throw new Error("Daily cap must be between 0 and 10000");
            }
            // An integer column will not take 12.7 silently in every driver.
            settings.identityVerificationDailyCap = Math.floor(cap);
        }

        await repo.save(settings);
        log.warn("Identity verification policy changed", {
            enabled: settings.identityVerificationEnabled,
            roles: settings.identityVerificationRoles,
            dailyCap: settings.identityVerificationDailyCap,
        });
        return this.policy();
    }

    /**
     * What it is costing. Stripe is the source of truth here rather than our
     * own rows, because our rows are reused and would under-count attempts.
     */
    async usage(): Promise<{
        configured: boolean;
        startedToday: number;
        monthToDate: { started: number; verified: number; estimatedUsd: number };
        lastMonth: { started: number; verified: number; estimatedUsd: number };
        recent: { id: string; status: string; created: string; userId: string | null }[];
    }> {
        if (!this.stripe) {
            return {
                configured: false,
                startedToday: 0,
                monthToDate: { started: 0, verified: 0, estimatedUsd: 0 },
                lastMonth: { started: 0, verified: 0, estimatedUsd: 0 },
                recent: [],
            };
        }

        const now = new Date();
        const startOfMonth = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1) / 1000;
        const startOfLastMonth = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1) / 1000;

        // One window covers both periods, so this is a single paged read.
        const sessions: Stripe.Identity.VerificationSession[] = [];
        let startingAfter: string | undefined;
        for (let page = 0; page < 20; page++) {
            const res: Stripe.ApiList<Stripe.Identity.VerificationSession> =
                await this.stripe.identity.verificationSessions.list({
                    created: { gte: Math.floor(startOfLastMonth) },
                    limit: 100,
                    ...(startingAfter ? { starting_after: startingAfter } : {}),
                });
            sessions.push(...res.data);
            if (!res.has_more || res.data.length === 0) break;
            startingAfter = res.data[res.data.length - 1].id;
        }

        const tally = (from: number, to: number) => {
            const inRange = sessions.filter((v) => v.created >= from && v.created < to);
            const verified = inRange.filter((v) => v.status === "verified").length;
            return {
                started: inRange.length,
                verified,
                estimatedUsd: Number((verified * COST_PER_VERIFICATION_USD).toFixed(2)),
            };
        };

        const midnight = new Date();
        midnight.setUTCHours(0, 0, 0, 0);
        const midnightSec = Math.floor(midnight.getTime() / 1000);

        return {
            configured: true,
            startedToday: sessions.filter((v) => v.created >= midnightSec).length,
            monthToDate: tally(startOfMonth, Number.MAX_SAFE_INTEGER),
            lastMonth: tally(startOfLastMonth, startOfMonth),
            recent: sessions
                .slice(0, 20)
                .map((v) => ({
                    id: v.id,
                    status: v.status,
                    created: new Date(v.created * 1000).toISOString(),
                    userId: (v.metadata && v.metadata.userId) || null,
                })),
        };
    }

    /** Guards the UNIQUE constraint on identifications.idNumber. */
    private async isIdNumberFree(idNumber: string, selfId: string): Promise<boolean> {
        const existing = await AppDataSource.getRepository(Identification).findOne({
            where: { idNumber },
            select: { id: true },
        });
        return !existing || existing.id === selfId;
    }
}
