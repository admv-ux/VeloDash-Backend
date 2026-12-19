import {
    Entity,
    PrimaryGeneratedColumn,
    Column,
    CreateDateColumn,
    UpdateDateColumn,
    Index,
} from "typeorm";

/**
 * A standing link between one Apify actor run and one store's shelf.
 *
 * Scrapes go stale: a grocery price moves weekly and a menu moves monthly,
 * and a buffer only covers drift it is bigger than. Rather than have someone
 * re-export a file and paste it in by hand every few days, Apify is pointed
 * at a webhook when its run finishes and the dataset is pulled in here.
 *
 * One row per store feed, holding exactly what the manual import form asks
 * for, so an automatic run and a hand import go through the same code and
 * produce the same result.
 */
@Entity("catalogue_feeds")
export class CatalogueFeed {
    @PrimaryGeneratedColumn("uuid")
    id: string;

    /** The store this feed stocks. */
    @Column({ type: "uuid" })
    @Index()
    merchantId: string;

    /** What an operator calls it, e.g. "Publix Pine Hills, weekly". */
    @Column({ type: "varchar", length: 120 })
    label: string;

    /**
     * The secret that must appear in the webhook URL.
     *
     * The endpoint cannot be behind an admin session: Apify calls it, not a
     * person. Without this, anyone who guessed a feed id could replace a
     * store's entire shelf, including its prices.
     */
    @Column({ type: "varchar", length: 64 })
    secret: string;

    /** Dispatch matches drivers against this, so an import without it is refused. */
    @Column({ type: "varchar", length: 16 })
    storeZipCode: string;

    @Column({ type: "varchar", length: 255, nullable: true })
    storeAddress: string | null;

    /** Covers the drift between the shelf a scrape saw and the till we pay at. */
    @Column({ type: "decimal", precision: 5, scale: 2, default: 7 })
    priceBufferPercent: number;

    @Column({ type: "varchar", length: 3, default: "USD" })
    currency: string;

    /**
     * Percent taken off every price before the buffer, for a menu scraped from
     * an aggregator rather than the store. 0 for a direct scrape.
     */
    @Column({ type: "decimal", precision: 5, scale: 2, default: 0 })
    aggregatorDiscountPercent: number;

    /**
     * How many days a scrape stays good for.
     *
     * Defaulted from the store's tier when the feed is created: a grocery
     * shelf weekly, a menu monthly. Stored per feed rather than looked up each
     * time so a branch that moves faster than its tier can be set on its own.
     */
    @Column({ type: "integer", default: 7 })
    refreshEveryDays: number;

    /** Off means the webhook is answered and ignored, rather than 404ing. */
    @Column({ type: "boolean", default: true })
    isActive: boolean;

    /** Filled in from the webhook payload, so the dashboard can show which actor. */
    @Column({ type: "varchar", length: 128, nullable: true })
    lastActorId: string | null;

    @Column({ type: "timestamp", nullable: true })
    lastRunAt: Date | null;

    /** ok, ignored or failed. Plain text: this is read, not branched on. */
    @Column({ type: "varchar", length: 16, nullable: true })
    lastStatus: string | null;

    @Column({ type: "integer", default: 0 })
    lastCreated: number;

    @Column({ type: "integer", default: 0 })
    lastUpdated: number;

    @Column({ type: "integer", default: 0 })
    lastSkipped: number;

    @Column({ type: "text", nullable: true })
    lastError: string | null;

    @CreateDateColumn()
    createdAt: Date;

    @UpdateDateColumn()
    updatedAt: Date;
}
