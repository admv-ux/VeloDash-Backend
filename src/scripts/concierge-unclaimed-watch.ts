import logger from "../utils/logger";
import { conciergeService, UNCLAIMED_ALERT_MINUTES } from "../services/concierge-service";

// Swept every minute, because the grace period is measured in minutes and a
// slower sweep would make the alert arrive later than it says it does.
const TICK_MS = 60 * 1000;

let running = false;

/**
 * Flag concierge jobs that were released to drivers and that nobody took.
 *
 * By the time one of these fires, the shopping is bought and packed and the
 * customer's two hour window is running, so the team has to either widen the
 * search and raise the pay or refund the order. Nothing here decides which:
 * it only makes sure somebody is told.
 */
export function startConciergeUnclaimedWatch(): void {
    const tick = async () => {
        if (running) return;
        running = true;
        try {
            const flagged = await conciergeService.flagUnclaimed();
            if (flagged > 0) {
                logger.warn("Concierge jobs flagged as unclaimed", { flagged });
            }
        } catch (err) {
            logger.warn("Concierge unclaimed sweep failed", { error: (err as Error).message });
        } finally {
            running = false;
        }
    };

    setInterval(tick, TICK_MS).unref();
    logger.info("Concierge unclaimed watch started", {
        tickMs: TICK_MS,
        afterMinutes: UNCLAIMED_ALERT_MINUTES,
    });
}
