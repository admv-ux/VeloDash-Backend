import { Between, IsNull, Not } from "typeorm";
import { AppDataSource } from "../../db/data-source";
import { ShopOrder, ShopOrderStatus } from "../../models/shop-order";
import { PlatformSettings } from "../../models/platform-settings";
import { EmailService } from "../email-service";
import { createServiceLogger } from "../../utils/logger";

const log = createServiceLogger("BasketRecoveryService");

/**
 * Baskets that were started and never paid for.
 *
 * Twenty checkout sessions were created over three days in November 2026 and
 * every one expired unpaid, several the same amount retried minutes apart.
 * Nobody was ever emailed about any of them. This is that email.
 */

export const RECOVERY_SETTINGS_COUNTRY = "DEFAULT";

/** Below this a shopper is probably still typing their card in. */
export const MIN_DELAY_MINUTES = 15;

/**
 * Past this the basket is cold and the nudge reads as creepy rather than
 * helpful, so it is dropped instead of sent late.
 */
export const MAX_AGE_HOURS = 72;

/** One nudge per basket. A sequence that repeats is what gets a sender blocked. */
export const MAX_EMAILS_PER_BASKET = 1;

export interface RecoveryPolicy {
    enabled: boolean;
    delayMinutes: number;
}

export class BasketRecoveryService {
    // Resolved on use, not at construction: this module is imported while the
    // data source is still connecting, and a repository grabbed then is a
    // repository on a connection that does not exist yet.
    private get orderRepo() {
        return AppDataSource.getRepository(ShopOrder);
    }

    private get settingsRepo() {
        return AppDataSource.getRepository(PlatformSettings);
    }

    async policy(): Promise<RecoveryPolicy> {
        const settings = await this.settingsRepo.findOne({
            where: { country: RECOVERY_SETTINGS_COUNTRY },
        });
        const raw = Number(settings?.shopBasketRecoveryDelayMinutes ?? 60);
        return {
            // Absent row means off: nothing should start mailing shoppers
            // because a settings row has not been created yet.
            enabled: settings?.shopBasketRecoveryEnabled ?? false,
            delayMinutes: Math.max(MIN_DELAY_MINUTES, Number.isFinite(raw) ? raw : 60),
        };
    }

    async setPolicy(input: { enabled?: boolean; delayMinutes?: number }): Promise<RecoveryPolicy> {
        let settings = await this.settingsRepo.findOne({
            where: { country: RECOVERY_SETTINGS_COUNTRY },
        });
        if (!settings) {
            settings = this.settingsRepo.create({
                country: RECOVERY_SETTINGS_COUNTRY,
            } as Partial<PlatformSettings>) as PlatformSettings;
        }
        if (input.enabled !== undefined) {
            settings.shopBasketRecoveryEnabled = Boolean(input.enabled);
        }
        if (input.delayMinutes !== undefined) {
            const n = Number(input.delayMinutes);
            if (!Number.isFinite(n) || n < MIN_DELAY_MINUTES || n > MAX_AGE_HOURS * 60) {
                throw new Error(
                    `Delay must be between ${MIN_DELAY_MINUTES} minutes and ${MAX_AGE_HOURS} hours`,
                );
            }
            settings.shopBasketRecoveryDelayMinutes = Math.floor(n);
        }
        await this.settingsRepo.save(settings);
        log.warn("Basket recovery policy changed", {
            enabled: settings.shopBasketRecoveryEnabled,
            delayMinutes: settings.shopBasketRecoveryDelayMinutes,
        });
        return this.policy();
    }

    /**
     * Baskets old enough to nudge but not so old the shopper has forgotten.
     * A paid order can never appear here: the status filter excludes it and
     * paidAt is checked again before anything is sent.
     */
    async pending(delayMinutes: number, now: Date = new Date()): Promise<ShopOrder[]> {
        const newest = new Date(now.getTime() - delayMinutes * 60_000);
        const oldest = new Date(now.getTime() - MAX_AGE_HOURS * 3_600_000);
        return this.orderRepo.find({
            where: {
                status: ShopOrderStatus.AWAITING_PAYMENT,
                paidAt: IsNull(),
                recoveryEmailSentAt: IsNull(),
                email: Not(IsNull()),
                createdAt: Between(oldest, newest),
            },
            order: { createdAt: "ASC" },
            take: 100,
        });
    }

    /** True when a nudge actually went out. */
    async sendOne(order: ShopOrder, shopBaseUrl: string): Promise<boolean> {
        // Re-read rather than trust the row we were handed: the shopper may
        // have paid in the seconds since the sweep picked it up.
        const fresh = await this.orderRepo.findOne({ where: { id: order.id } });
        if (!fresh) return false;
        if (fresh.status !== ShopOrderStatus.AWAITING_PAYMENT || fresh.paidAt) return false;
        if (fresh.recoveryEmailCount >= MAX_EMAILS_PER_BASKET) return false;
        if (!fresh.email) return false;

        // Claim it first. If the send throws we have still recorded the
        // attempt, because a retry loop that mails on every tick is worse
        // than a nudge that never arrives.
        fresh.recoveryEmailSentAt = new Date();
        fresh.recoveryEmailCount = (fresh.recoveryEmailCount || 0) + 1;
        await this.orderRepo.save(fresh);

        const names = (Array.isArray(fresh.items) ? fresh.items : [])
            .map((i: any) => String(i?.name ?? "").trim())
            .filter(Boolean);

        const sent = await EmailService.sendBasketRecovery({
            to: fresh.email,
            orderNumber: fresh.orderNumber,
            itemNames: names,
            total: Number(fresh.total).toFixed(2),
            currency: fresh.currency || "USD",
            resumeUrl: `${shopBaseUrl.replace(/\/+$/, "")}/order/${fresh.id}`,
        });

        log.info("Basket recovery email", { orderId: fresh.id, sent });
        return sent;
    }

    async runOnce(shopBaseUrl: string): Promise<{ considered: number; sent: number; skipped: string }> {
        const policy = await this.policy();
        if (!policy.enabled) return { considered: 0, sent: 0, skipped: "switched off" };

        const baskets = await this.pending(policy.delayMinutes);
        let sent = 0;
        for (const basket of baskets) {
            try {
                if (await this.sendOne(basket, shopBaseUrl)) sent += 1;
            } catch (e) {
                log.warn("Basket recovery send failed", {
                    orderId: basket.id,
                    error: (e as Error).message,
                });
            }
        }
        return { considered: baskets.length, sent, skipped: "" };
    }

    /** What the dashboard shows, so abandoned baskets stop being invisible. */
    async stats() {
        const policy = await this.policy();
        const [abandoned, emailed, recovered, paid] = await Promise.all([
            this.orderRepo.count({ where: { status: ShopOrderStatus.AWAITING_PAYMENT } }),
            this.orderRepo.count({ where: { recoveryEmailSentAt: Not(IsNull()) } }),
            this.orderRepo.count({
                where: { status: ShopOrderStatus.PAID, recoveryEmailSentAt: Not(IsNull()) },
            }),
            this.orderRepo.count({ where: { status: ShopOrderStatus.PAID } }),
        ]);
        const recent = await this.orderRepo.find({
            where: { status: ShopOrderStatus.AWAITING_PAYMENT },
            order: { createdAt: "DESC" },
            take: 20,
            select: ["id", "orderNumber", "email", "total", "currency", "createdAt", "recoveryEmailSentAt"],
        });
        return {
            policy,
            abandoned,
            emailed,
            recovered,
            paid,
            // Guarding the divide keeps an empty shop from reporting NaN%.
            recoveryRate: emailed > 0 ? Number(((recovered / emailed) * 100).toFixed(1)) : 0,
            recent,
        };
    }
}

export const basketRecoveryService = new BasketRecoveryService();
