import { Request, Response } from "express";
import { AuthRequest } from "../middleware/role-middleware";
import { catalogueFeedService, feedStaleness } from "../services/catalogue-feed-service";
import { createServiceLogger } from "../utils/logger";

const log = createServiceLogger("CatalogueFeedController");

/** Where Apify should call us. Matches the route mounted in index.ts. */
export function webhookBaseUrl(): string {
    const base = (
        process.env.API_PUBLIC_URL ||
        process.env.PUBLIC_BASE_URL ||
        "https://api.velocouriersvc.com"
    ).replace(/\/+$/, "").replace(/\/api\/v1$/i, "");
    return `${base}/api/v1/webhooks/apify/catalogue`;
}

/** The full URL to paste into an actor's integrations tab, secret and all. */
function toAdminShape(feed: any) {
    return {
        id: feed.id,
        merchantId: feed.merchantId,
        label: feed.label,
        storeZipCode: feed.storeZipCode,
        storeAddress: feed.storeAddress,
        priceBufferPercent: Number(feed.priceBufferPercent),
        aggregatorDiscountPercent: Number(feed.aggregatorDiscountPercent || 0),
        currency: feed.currency,
        isActive: feed.isActive,
        refreshEveryDays: Number(feed.refreshEveryDays || 7),
        // Worked out here rather than in the browser so the dashboard and a
        // test are reading the same arithmetic.
        ...(() => {
            const s = feedStaleness(feed);
            return { dueAt: s.dueAt, overdueDays: s.overdueDays, isStale: s.isStale };
        })(),
        lastActorId: feed.lastActorId,
        lastRunAt: feed.lastRunAt,
        lastStatus: feed.lastStatus,
        lastCreated: feed.lastCreated,
        lastUpdated: feed.lastUpdated,
        lastSkipped: feed.lastSkipped,
        lastError: feed.lastError,
        createdAt: feed.createdAt,
        webhookUrl: `${webhookBaseUrl()}/${feed.id}?token=${feed.secret}`,
    };
}

/** Everything a caller can fix by typing something different is a 400. */
function statusFor(message: string): number {
    return message.includes("required") ||
        message.includes("must be") ||
        message.includes("not found")
        ? 400
        : 500;
}

export class CatalogueFeedController {
    list = async (_req: AuthRequest, res: Response) => {
        try {
            const feeds = await catalogueFeedService.list();
            return res.json({ feeds: feeds.map(toAdminShape), total: feeds.length });
        } catch (e) {
            log.error("list feeds failed", { error: (e as Error).message });
            return res.status(500).json({ message: "Internal server error" });
        }
    };

    create = async (req: AuthRequest, res: Response) => {
        try {
            const feed = await catalogueFeedService.create({
                merchantId: req.body.merchantId,
                label: req.body.label,
                storeZipCode: req.body.storeZipCode,
                storeAddress: req.body.storeAddress,
                priceBufferPercent:
                    req.body.priceBufferPercent === undefined
                        ? undefined
                        : Number(req.body.priceBufferPercent),
                aggregatorDiscountPercent:
                    req.body.aggregatorDiscountPercent === undefined
                        ? undefined
                        : Number(req.body.aggregatorDiscountPercent),
                currency: req.body.currency,
                isActive: req.body.isActive,
                refreshEveryDays:
                    req.body.refreshEveryDays === undefined
                        ? undefined
                        : Number(req.body.refreshEveryDays),
            });
            return res.status(201).json({ message: "Feed created", feed: toAdminShape(feed) });
        } catch (e) {
            const message = (e as Error).message;
            if (statusFor(message) === 400) return res.status(400).json({ message });
            log.error("create feed failed", { error: message });
            return res.status(500).json({ message: "Internal server error" });
        }
    };

    update = async (req: AuthRequest, res: Response) => {
        try {
            const feed = await catalogueFeedService.update(req.params.id, {
                label: req.body.label,
                storeZipCode: req.body.storeZipCode,
                storeAddress: req.body.storeAddress,
                priceBufferPercent:
                    req.body.priceBufferPercent === undefined
                        ? undefined
                        : Number(req.body.priceBufferPercent),
                aggregatorDiscountPercent:
                    req.body.aggregatorDiscountPercent === undefined
                        ? undefined
                        : Number(req.body.aggregatorDiscountPercent),
                currency: req.body.currency,
                isActive: req.body.isActive,
                refreshEveryDays:
                    req.body.refreshEveryDays === undefined
                        ? undefined
                        : Number(req.body.refreshEveryDays),
            });
            return res.json({ message: "Feed saved", feed: toAdminShape(feed) });
        } catch (e) {
            const message = (e as Error).message;
            if (statusFor(message) === 400) return res.status(400).json({ message });
            log.error("update feed failed", { error: message });
            return res.status(500).json({ message: "Internal server error" });
        }
    };

    remove = async (req: AuthRequest, res: Response) => {
        try {
            await catalogueFeedService.remove(req.params.id);
            return res.json({ message: "Feed removed" });
        } catch (e) {
            const message = (e as Error).message;
            if (message.includes("not found")) return res.status(400).json({ message });
            log.error("remove feed failed", { error: message });
            return res.status(500).json({ message: "Internal server error" });
        }
    };

    rotate = async (req: AuthRequest, res: Response) => {
        try {
            const feed = await catalogueFeedService.rotateSecret(req.params.id);
            return res.json({
                message: "New URL issued. The old one no longer works.",
                feed: toAdminShape(feed),
            });
        } catch (e) {
            const message = (e as Error).message;
            if (message.includes("not found")) return res.status(400).json({ message });
            log.error("rotate feed failed", { error: message });
            return res.status(500).json({ message: "Internal server error" });
        }
    };

    /**
     * POST /webhooks/apify/catalogue/:id?token=...
     *
     * Called by Apify, not by a person, so there is no session to check: the
     * token in the URL is the whole of the authentication. An unknown feed and
     * a wrong token answer identically, so this cannot be used to discover
     * which feed ids exist.
     *
     * Always 200 once the token checks out, including when the import fails.
     * Apify retries a non-2xx, and retrying a scrape we could not read just
     * fails again more loudly; the failure is recorded on the feed instead.
     */
    webhook = async (req: Request, res: Response) => {
        const token = req.query.token ?? (req.body && req.body.token);
        try {
            const outcome = await catalogueFeedService.handleWebhook(
                req.params.id,
                token,
                req.body,
            );
            return res.json(outcome);
        } catch (e) {
            const message = (e as Error).message;
            if (message === "Unknown feed") {
                return res.status(404).json({ message });
            }
            log.error("apify webhook failed", { error: message });
            return res.status(500).json({ message: "Internal server error" });
        }
    };
}
