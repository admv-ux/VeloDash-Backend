import logger from "../utils/logger";
import { basketRecoveryService } from "../services/shop/basket-recovery-service";

/**
 * How often abandoned baskets are swept. Fifteen minutes is fine granularity
 * for a nudge that is deliberately an hour late: a tighter tick would only add
 * database reads.
 */
const TICK_MS = 15 * 60 * 1000;

let running = false;

function shopBaseUrl(): string {
    return (process.env.SHOP_BASE_URL || "https://shopvelodash.com").replace(/\/+$/, "");
}

/**
 * Nudge shoppers who built a basket and never paid.
 *
 * Does nothing at all until an admin turns it on, so installing this job
 * cannot by itself send mail to a customer.
 */
export function startBasketRecovery(): void {
    const tick = async () => {
        if (running) return;
        running = true;
        try {
            const result = await basketRecoveryService.runOnce(shopBaseUrl());
            if (result.sent > 0) {
                logger.info("Basket recovery emails sent", {
                    sent: result.sent,
                    considered: result.considered,
                });
            }
        } catch (err) {
            logger.warn("Basket recovery tick failed", { error: (err as Error).message });
        } finally {
            running = false;
        }
    };

    setInterval(tick, TICK_MS);
    logger.info("Basket recovery job started", { tickMs: TICK_MS });
}
