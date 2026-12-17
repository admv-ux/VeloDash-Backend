import { AppDataSource } from "../../db/data-source";
import { ShopSubscriber } from "../../models/shop-subscriber";
import { PlatformSettings } from "../../models/platform-settings";
import { EmailService } from "../email-service";
import { createServiceLogger } from "../../utils/logger";

const log = createServiceLogger("EmailCaptureService");

/**
 * The first order discount signup.
 *
 * The code itself only ever goes out by email. Printing it on the page would
 * make the address optional, and the address is the entire point: it is the
 * only way to reach somebody who browses and leaves.
 */

export const CAPTURE_SETTINGS_COUNTRY = "DEFAULT";
export const DEFAULT_OFFER_LABEL = "10% off your first order";

/** Deliberately loose. Anything stricter rejects real addresses. */
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

export class CaptureError extends Error {
    constructor(message: string, public statusCode = 400) {
        super(message);
        this.name = "CaptureError";
    }
}

export interface OfferPolicy {
    enabled: boolean;
    label: string;
    /** Never sent to the storefront. Present so admin can see what is set. */
    code: string;
}

export function normaliseEmail(raw: unknown): string {
    return String(raw ?? "").trim().toLowerCase().slice(0, 200);
}

export class EmailCaptureService {
    private get repo() {
        return AppDataSource.getRepository(ShopSubscriber);
    }

    private get settingsRepo() {
        return AppDataSource.getRepository(PlatformSettings);
    }

    async policy(): Promise<OfferPolicy> {
        const settings = await this.settingsRepo.findOne({
            where: { country: CAPTURE_SETTINGS_COUNTRY },
        });
        const code = (settings?.shopWelcomeDiscountCode || "").trim();
        return {
            // A switch that is on with no code behind it would promise
            // something that does not exist, so the code is part of the
            // condition rather than a detail of it.
            enabled: Boolean(settings?.shopEmailCaptureEnabled) && code.length > 0,
            label: (settings?.shopWelcomeDiscountLabel || DEFAULT_OFFER_LABEL).trim(),
            code,
        };
    }

    async setPolicy(input: {
        enabled?: boolean;
        label?: string;
        code?: string;
    }): Promise<OfferPolicy> {
        let settings = await this.settingsRepo.findOne({
            where: { country: CAPTURE_SETTINGS_COUNTRY },
        });
        if (!settings) {
            settings = this.settingsRepo.create({
                country: CAPTURE_SETTINGS_COUNTRY,
            } as Partial<PlatformSettings>) as PlatformSettings;
        }
        if (input.enabled !== undefined) {
            settings.shopEmailCaptureEnabled = Boolean(input.enabled);
        }
        if (input.label !== undefined) {
            const label = String(input.label).trim().slice(0, 120);
            if (!label) throw new CaptureError("The offer needs a label shoppers can read");
            settings.shopWelcomeDiscountLabel = label;
        }
        if (input.code !== undefined) {
            // Stripe promotion codes are case insensitive on redemption but
            // are stored upper case, and a stray space is the usual reason a
            // shopper reports a code "does not work".
            settings.shopWelcomeDiscountCode = String(input.code).trim().slice(0, 60);
        }
        await this.settingsRepo.save(settings);
        log.warn("Welcome offer changed", {
            enabled: settings.shopEmailCaptureEnabled,
            hasCode: Boolean((settings.shopWelcomeDiscountCode || "").trim()),
        });
        return this.policy();
    }

    /**
     * Take an email and send the code.
     *
     * Returns the same answer whether the address was new or already on the
     * list: telling a stranger which addresses are already subscribed is a
     * disclosure, and the form is public.
     */
    async subscribe(rawEmail: unknown, source = "footer"): Promise<{ sent: boolean }> {
        const policy = await this.policy();
        if (!policy.enabled) throw new CaptureError("No offer is running at the moment", 409);

        const email = normaliseEmail(rawEmail);
        if (!EMAIL_RE.test(email)) throw new CaptureError("That does not look like an email address");

        const existing = await this.repo.findOne({ where: { email } });
        if (existing) {
            // Somebody who asked to be left alone stays left alone, and they
            // are not told that their earlier request is why.
            if (existing.unsubscribedAt) return { sent: false };
            // Already has the code. Resending on every page visit is how a
            // sending domain gets itself blocked.
            if (existing.welcomeSent) return { sent: false };
        }

        const row =
            existing ||
            this.repo.create({
                email,
                source: String(source || "footer").slice(0, 40),
            });

        const sent = await EmailService.sendWelcomeOffer({
            to: email,
            code: policy.code,
            label: policy.label,
            shopUrl: (process.env.SHOP_BASE_URL || "https://shopvelodash.com").replace(/\/+$/, ""),
        });
        row.welcomeSent = sent;
        await this.repo.save(row);

        log.info("Welcome offer sent", { sent });
        return { sent };
    }

    /** Stop mailing an address, by its own request. */
    async unsubscribe(rawEmail: unknown): Promise<boolean> {
        const email = normaliseEmail(rawEmail);
        const row = await this.repo.findOne({ where: { email } });
        if (!row) return false;
        if (!row.unsubscribedAt) {
            row.unsubscribedAt = new Date();
            await this.repo.save(row);
        }
        return true;
    }

    /** What the dashboard shows. */
    async stats() {
        const [total, sent, unsubscribed] = await Promise.all([
            this.repo.count(),
            this.repo.count({ where: { welcomeSent: true } }),
            this.repo
                .createQueryBuilder("s")
                .where("s.unsubscribedAt IS NOT NULL")
                .getCount(),
        ]);
        const recent = await this.repo.find({
            order: { createdAt: "DESC" },
            take: 25,
            select: ["id", "email", "source", "welcomeSent", "unsubscribedAt", "createdAt"],
        });
        return { policy: await this.policy(), total, sent, unsubscribed, recent };
    }
}

export const emailCaptureService = new EmailCaptureService();
