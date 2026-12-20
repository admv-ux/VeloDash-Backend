import { Entity, PrimaryGeneratedColumn, Column, OneToOne, JoinColumn, CreateDateColumn, UpdateDateColumn, ManyToOne, Index } from "typeorm";
import { User } from "./user";
import { Identification } from "./identification";
import { ConciergeTier } from "../config/concierge-chains";

/**
 * How an order placed with this store actually gets bought.
 *
 * MERCHANT_DIRECT is the normal case: the merchant is on the platform, sees
 * the order and prepares it. CONCIERGE_PICKUP is for stores we have no
 * relationship with: we buy the order on their own site with our card and a
 * driver collects it from their curbside counter.
 */
export enum FulfillmentType {
    MERCHANT_DIRECT = "merchant_direct",
    CONCIERGE_PICKUP = "concierge_pickup",
}

export enum MerchantVerificationStatus {
    PENDING = "pending",
    APPROVED = "approved",
    REJECTED = "rejected",
}

@Entity("merchant_profiles")
export class MerchantProfile {
    @PrimaryGeneratedColumn("uuid")
    id: string;

    @Column({ type: "uuid" })
    userId: string;

    @Column({ type: "varchar", length: 255 })
    businessName: string;

    @Column({ type: "varchar", length: 100 })
    category: string;

    @Column({ type: "varchar", length: 255, nullable: true })
    businessEmail: string | null;

    @Column({ type: "varchar", length: 20, nullable: true })
    businessPhone: string | null;

    @Column({ type: "text" })
    address: string;

    @Column({ type: "double precision", nullable: true })
    latitude: number | null;

    @Column({ type: "double precision", nullable: true })
    longitude: number | null;

    @Column({ type: "varchar", length: 100, nullable: true })
    region: string | null;

    @Column({ type: "text", nullable: true })
    registrationDocUrl: string | null;

    @Column({
        type: "enum",
        enum: MerchantVerificationStatus,
        default: MerchantVerificationStatus.PENDING,
    })
    status: MerchantVerificationStatus;

    // ── Marketplace Fields ──
    @Column({ type: "text", nullable: true })
    description: string | null;

    @Column({ type: "text", nullable: true })
    coverImageUrl: string | null;

    /**
     * The shop's mark, shown on the store card and used as the stand-in on
     * any product of theirs that has no picture of its own.
     *
     * A scraped catalogue usually arrives with no usable images at all, and
     * a shelf of grey boxes tells a shopper nothing about whose shelf it is.
     * A chain's mark is the one picture we can always be sure of.
     */
    @Column({ type: "text", nullable: true })
    logoUrl: string | null;

    @Column({ type: "varchar", length: 255, nullable: true, unique: true })
    @Index()
    slug: string | null;

    @Column({ type: "boolean", default: false })
    isOpen: boolean;

    @Column({ type: "varchar", length: 20, default: "weekly" })
    payoutSchedule: string; // "daily" | "weekly" | "manual"

    @Column({ type: "varchar", length: 100, nullable: true })
    payoutMethod: string | null;

    @Column({ type: "varchar", length: 100, nullable: true })
    payoutAccount: string | null;

    // ── Payout bank details (Paystack transfer recipient) ──
    @Column({ type: "varchar", length: 20, nullable: true })
    bankCode: string | null;

    @Column({ type: "varchar", length: 50, nullable: true })
    accountNumber: string | null;

    @Column({ type: "varchar", length: 150, nullable: true })
    accountName: string | null;

    @Column({ type: "varchar", length: 150, nullable: true })
    bankName: string | null;

    @Column({ type: "boolean", default: false })
    bankVerified: boolean;

    @Column({ type: "decimal", precision: 5, scale: 2, nullable: true })
    commissionRate: number | null; // overrides platform default

    @Column({ type: "decimal", precision: 5, scale: 2, nullable: true })
    serviceFeeRate: number | null; // overrides platform default

    @Column({ type: "decimal", precision: 5, scale: 2, nullable: true })
    pickupFeeRate: number | null; // overrides platform default

    @Column({ type: "boolean", default: false })
    autoAcceptOrders: boolean; // skip manual confirm

    @Column({ type: "boolean", default: true })
    isPublicRatings: boolean; // show customer feedback publicly

    // ── Service delivery settings (professional services vertical) ──
    // In-call: customers come to the provider. Out-call: provider travels.
    // A service profile cannot go live with both switched off.
    @Column({ type: "boolean", default: true })
    inCallEnabled: boolean;

    @Column({ type: "boolean", default: false })
    outCallEnabled: boolean;

    // Max distance (km) the provider travels for out-call jobs. Hard cap 20.
    @Column({ type: "decimal", precision: 5, scale: 2, default: 20 })
    travelDistanceKm: number;

    // Out-call travel fees: flat base + per-km, in the provider's currency.
    @Column({ type: "decimal", precision: 12, scale: 2, default: 0 })
    travelFeeBase: number;

    @Column({ type: "decimal", precision: 12, scale: 2, default: 0 })
    travelFeePerKm: number;

    // Provider's IANA timezone; booking times are shown in this timezone.
    @Column({ type: "varchar", length: 60, default: "Africa/Accra" })
    timezone: string;

    // ── Fulfilment ──

    @Column({
        type: "enum",
        enum: FulfillmentType,
        default: FulfillmentType.MERCHANT_DIRECT,
    })
    @Index()
    fulfillmentType: FulfillmentType;

    /**
     * Zip of the physical store, used to match drivers to the pickup. Held
     * separately from `address` because dispatch needs to compare it exactly
     * and parsing it out of a free-text address is not reliable.
     */
    @Column({ type: "varchar", length: 12, nullable: true })
    @Index()
    storeZipCode: string | null;

    /** Where the driver actually goes. Often a different door to `address`. */
    @Column({ type: "text", nullable: true })
    storePickupAddress: string | null;

    /**
     * Which of the three concierge shelves this store sits on. Decides the
     * lead time, the closing buffer and how the queue is filtered.
     */
    @Column({ type: "enum", enum: ConciergeTier, nullable: true })
    @Index()
    conciergeTier: ConciergeTier | null;

    /**
     * Which chain in `concierge-chains.ts` this store belongs to. Held by
     * slug rather than by name so a store survives a chain being renamed.
     */
    @Column({ type: "varchar", length: 60, nullable: true })
    @Index()
    conciergeChainSlug: string | null;

    /**
     * How long after the order is placed the store usually has it packed.
     * Feeds the earliest delivery window we are willing to offer.
     *
     * Null means "whatever the tier says". The two have to stay tellable
     * apart: if this defaulted to a number, every fast-food store would
     * silently inherit the grocery lead time and offer windows an hour later
     * than it could actually serve.
     */
    @Column({ type: "int", nullable: true })
    conciergePrepMinutes: number | null;

    /**
     * Stop offering windows at this branch until this moment passes.
     *
     * For a public holiday, a store that has stopped taking pickup orders, or a
     * zip we have no drivers in this week. Separate from isOpen because that
     * is the merchant's own switch and this one is ours.
     */
    @Column({ type: "timestamptz", nullable: true })
    conciergePausedUntil: Date | null;

    /** Why it is paused, shown to whoever finds it paused next week. */
    @Column({ type: "varchar", length: 200, nullable: true })
    conciergePauseReason: string | null;

    @CreateDateColumn()
    createdAt: Date;

    @UpdateDateColumn()
    updatedAt: Date;

    @Column({ type: "uuid", nullable: true })
    identificationId: string | null;

    @OneToOne(() => User, (user: User) => user.merchantProfile, { onDelete: "CASCADE" })
    @JoinColumn({ name: "userId" })
    user: User;

    @ManyToOne(() => Identification, { nullable: true })
    @JoinColumn({ name: "identificationId" })
    identification: Identification | null;
}
