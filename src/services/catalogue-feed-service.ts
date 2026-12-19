import crypto from "crypto";
import { AppDataSource } from "../db/data-source";
import { CatalogueFeed } from "../models/catalogue-feed";
import { MerchantProfile } from "../models/merchant-profile";
import {
    catalogueImportService,
    DEFAULT_PRICE_BUFFER_PERCENT,
    MAX_PRODUCTS_PER_IMPORT,
} from "./catalogue-import-service";
import { createServiceLogger } from "../utils/logger";
import { ConciergeTier, TIER_REFRESH_DAYS } from "../config/concierge-chains";

const log = createServiceLogger("CatalogueFeedService");

/**
 * Standing Apify feeds: a scrape finishes, Apify calls us, the shelf updates.
 *
 * The manual import still exists and is still the way a new store is brought
 * on. This is what keeps one from going stale afterwards, which matters
 * because the price buffer only covers drift smaller than itself: a shelf
 * three weeks old is a loss on every order, not a margin.
 */

/** The only Apify event worth acting on. A failed run has no dataset to read. */
export const RUN_SUCCEEDED = "ACTOR.RUN.SUCCEEDED";

export const APIFY_API_BASE = process.env.APIFY_API_BASE || "https://api.apify.com/v2";

/** How long we will wait on Apify before giving up on a run. */
const FETCH_TIMEOUT_MS = 60_000;

export interface FeedInput {
    merchantId: string;
    label: string;
    storeZipCode: string;
    storeAddress?: string | null;
    priceBufferPercent?: number;
    aggregatorDiscountPercent?: number;
    currency?: string;
    isActive?: boolean;
    refreshEveryDays?: number;
}

/**
 * Whether a shelf is still worth trusting, and by how much it is out.
 *
 * Pure, so the figure on the dashboard and the figure in a test are the same
 * arithmetic. A feed that has never run is overdue from the day it was made:
 * an empty shelf is not a fresh one.
 */
export function feedStaleness(
    feed: Pick<CatalogueFeed, "lastRunAt" | "refreshEveryDays" | "createdAt">,
    now: Date = new Date(),
): { dueAt: Date; overdueDays: number; isStale: boolean } {
    const days = Number(feed.refreshEveryDays) > 0 ? Number(feed.refreshEveryDays) : 7;
    const from = feed.lastRunAt ? new Date(feed.lastRunAt) : new Date(feed.createdAt);
    const dueAt = new Date(from.getTime() + days * 24 * 60 * 60_000);
    const overdueMs = now.getTime() - dueAt.getTime();
    return {
        dueAt,
        overdueDays: overdueMs > 0 ? Math.floor(overdueMs / (24 * 60 * 60_000)) : 0,
        isStale: overdueMs > 0,
    };
}

export interface WebhookOutcome {
    status: "ok" | "ignored" | "failed";
    reason?: string;
    created?: number;
    updated?: number;
    skipped?: number;
}

/** A URL-safe secret. 32 bytes of randomness, not a guessable id. */
export function newSecret(): string {
    return crypto.randomBytes(24).toString("base64url");
}

/**
 * Compare in constant time. A plain === leaks, one character at a time, how
 * much of a guess was right, and this secret is the only thing protecting a
 * store's prices from anyone who can reach the endpoint.
 */
export function secretMatches(given: unknown, expected: string): boolean {
    if (typeof given !== "string" || given.length !== expected.length) return false;
    return crypto.timingSafeEqual(Buffer.from(given), Buffer.from(expected));
}

/** Where Apify puts the rows of a finished run. */
export function datasetIdOf(payload: any): string | null {
    const id = payload?.resource?.defaultDatasetId ?? payload?.defaultDatasetId;
    return typeof id === "string" && id.trim() ? id.trim() : null;
}

export class CatalogueFeedService {
    private feedRepo = AppDataSource.getRepository(CatalogueFeed);
    private merchantProfileRepo = AppDataSource.getRepository(MerchantProfile);

    async list(): Promise<CatalogueFeed[]> {
        return this.feedRepo.find({ order: { createdAt: "DESC" } });
    }

    async create(input: FeedInput): Promise<CatalogueFeed> {
        this.validate(input);
        const profile = await this.merchantProfileRepo.findOne({
            where: { userId: input.merchantId },
        });
        if (!profile) throw new Error("Store not found");

        const feed = this.feedRepo.create({
            merchantId: input.merchantId,
            label: input.label.trim(),
            secret: newSecret(),
            storeZipCode: input.storeZipCode.trim(),
            storeAddress: input.storeAddress?.trim() || null,
            priceBufferPercent: input.priceBufferPercent ?? DEFAULT_PRICE_BUFFER_PERCENT,
            aggregatorDiscountPercent: input.aggregatorDiscountPercent ?? 0,
            currency: (input.currency || "USD").toUpperCase(),
            isActive: input.isActive ?? true,
            // A menu does not need re-scraping as often as a grocery shelf, so
            // the cadence follows the tier unless somebody sets it.
            refreshEveryDays:
                input.refreshEveryDays ??
                TIER_REFRESH_DAYS[profile.conciergeTier ?? ConciergeTier.GROCERY_RETAIL],
        });
        return this.feedRepo.save(feed);
    }

    async update(id: string, patch: Partial<FeedInput>): Promise<CatalogueFeed> {
        const feed = await this.feedRepo.findOne({ where: { id } });
        if (!feed) throw new Error("Feed not found");

        const merged = { ...feed, ...patch } as FeedInput;
        this.validate(merged);

        if (patch.label !== undefined) feed.label = patch.label.trim();
        if (patch.storeZipCode !== undefined) feed.storeZipCode = patch.storeZipCode.trim();
        if (patch.storeAddress !== undefined) feed.storeAddress = patch.storeAddress?.trim() || null;
        if (patch.priceBufferPercent !== undefined) feed.priceBufferPercent = patch.priceBufferPercent;
        if (patch.aggregatorDiscountPercent !== undefined) {
            feed.aggregatorDiscountPercent = patch.aggregatorDiscountPercent;
        }
        if (patch.refreshEveryDays !== undefined) feed.refreshEveryDays = patch.refreshEveryDays;
        if (patch.currency !== undefined) feed.currency = (patch.currency || "USD").toUpperCase();
        if (patch.isActive !== undefined) feed.isActive = patch.isActive;

        return this.feedRepo.save(feed);
    }

    async remove(id: string): Promise<void> {
        const feed = await this.feedRepo.findOne({ where: { id } });
        if (!feed) throw new Error("Feed not found");
        await this.feedRepo.remove(feed);
    }

    /** Invalidates the old webhook URL. Use when a secret has been seen by the wrong eyes. */
    async rotateSecret(id: string): Promise<CatalogueFeed> {
        const feed = await this.feedRepo.findOne({ where: { id } });
        if (!feed) throw new Error("Feed not found");
        feed.secret = newSecret();
        return this.feedRepo.save(feed);
    }

    private validate(input: FeedInput): void {
        if (!input.merchantId) throw new Error("merchantId is required");
        if (!input.label?.trim()) throw new Error("label is required");
        if (!input.storeZipCode?.trim()) {
            throw new Error("storeZipCode is required: dispatch matches drivers against it");
        }
        const buffer = input.priceBufferPercent ?? DEFAULT_PRICE_BUFFER_PERCENT;
        if (!Number.isFinite(Number(buffer)) || Number(buffer) < 0 || Number(buffer) > 100) {
            throw new Error("priceBufferPercent must be between 0 and 100");
        }
        const strip = Number(input.aggregatorDiscountPercent ?? 0);
        if (!Number.isFinite(strip) || strip < 0 || strip >= 100) {
            throw new Error("aggregatorDiscountPercent must be between 0 and 99");
        }
        const days = Number(input.refreshEveryDays ?? 7);
        if (!Number.isFinite(days) || days < 1 || days > 365) {
            throw new Error("refreshEveryDays must be between 1 and 365");
        }
    }

    /**
     * Pull one Apify dataset. `clean=true` drops the empty and hidden rows the
     * platform adds, so what arrives is what the actor actually scraped.
     */
    async fetchDataset(datasetId: string): Promise<unknown[]> {
        const url =
            `${APIFY_API_BASE}/datasets/${encodeURIComponent(datasetId)}/items` +
            `?clean=true&format=json&limit=${MAX_PRODUCTS_PER_IMPORT}`;
        const token = process.env.APIFY_TOKEN;

        const res = await fetch(url, {
            headers: token ? { Authorization: `Bearer ${token}` } : {},
            signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        });
        if (!res.ok) {
            throw new Error(`Apify returned ${res.status} for dataset ${datasetId}`);
        }
        const rows = await res.json();
        if (!Array.isArray(rows)) throw new Error("Apify dataset was not a list of rows");
        return rows;
    }

    /**
     * What a webhook call does.
     *
     * Every outcome is written back onto the feed, including the failures:
     * a scrape that silently stopped working looks exactly like one that
     * never ran, and the dashboard has to be able to tell them apart.
     */
    async handleWebhook(id: string, token: unknown, payload: any): Promise<WebhookOutcome> {
        const feed = await this.feedRepo.findOne({ where: { id } });
        // No feed and a bad secret answer the same way, so this cannot be used
        // to find out which feed ids exist.
        if (!feed || !secretMatches(token, feed.secret)) {
            throw new Error("Unknown feed");
        }

        const eventType = payload?.eventType;
        const actorId = payload?.eventData?.actorId ?? null;

        if (!feed.isActive) {
            return this.record(feed, { status: "ignored", reason: "Feed is switched off" }, actorId);
        }
        if (eventType !== RUN_SUCCEEDED) {
            // Apify can be configured to send more than the one event. The
            // others are acknowledged so it does not retry them.
            return this.record(
                feed,
                { status: "ignored", reason: `Ignoring ${eventType || "an event with no type"}` },
                actorId,
            );
        }

        const datasetId = datasetIdOf(payload);
        if (!datasetId) {
            return this.record(
                feed,
                { status: "failed", reason: "The run carried no dataset id" },
                actorId,
            );
        }

        try {
            const rows = await this.fetchDataset(datasetId);
            const result = await catalogueImportService.importStore({
                merchantId: feed.merchantId,
                storeZipCode: feed.storeZipCode,
                storeAddress: feed.storeAddress ?? undefined,
                priceBufferPercent: Number(feed.priceBufferPercent),
                aggregatorDiscountPercent: Number(feed.aggregatorDiscountPercent || 0),
                currency: feed.currency,
                rows,
            });
            log.info("Catalogue feed imported", {
                feedId: feed.id,
                created: result.created,
                updated: result.updated,
                skipped: result.skipped.length,
            });
            return this.record(
                feed,
                {
                    status: "ok",
                    created: result.created,
                    updated: result.updated,
                    skipped: result.skipped.length,
                },
                actorId,
            );
        } catch (e) {
            const reason = (e as Error).message;
            log.error("Catalogue feed failed", { feedId: feed.id, error: reason });
            return this.record(feed, { status: "failed", reason }, actorId);
        }
    }

    private async record(
        feed: CatalogueFeed,
        outcome: WebhookOutcome,
        actorId: string | null,
    ): Promise<WebhookOutcome> {
        feed.lastRunAt = new Date();
        feed.lastStatus = outcome.status;
        feed.lastActorId = actorId ?? feed.lastActorId;
        feed.lastCreated = outcome.created ?? 0;
        feed.lastUpdated = outcome.updated ?? 0;
        feed.lastSkipped = outcome.skipped ?? 0;
        feed.lastError = outcome.status === "ok" ? null : outcome.reason ?? null;
        await this.feedRepo.save(feed);
        return outcome;
    }
}

export const catalogueFeedService = new CatalogueFeedService();
