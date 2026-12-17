import {
    Entity,
    PrimaryGeneratedColumn,
    Column,
    CreateDateColumn,
    UpdateDateColumn,
    Index,
} from "typeorm";

export enum ShopOrderStatus {
    AWAITING_PAYMENT = "awaiting_payment",
    PAID = "paid",
    PAYMENT_FAILED = "payment_failed",
    CANCELLED = "cancelled",
}

/**
 * Where the goods are, which is NOT the same question as whether the money
 * arrived. Kept separate from `status` so a paid order whose supplier push
 * failed is visibly paid and visibly unfulfilled.
 */
export enum ShopFulfillmentStatus {
    NOT_STARTED = "not_started",
    PUSHED_TO_STORE = "pushed_to_store",
    FULFILLING = "fulfilling",
    SHIPPED = "shipped",
    DELIVERED = "delivered",
    FAILED = "failed",
}

/** One line, priced at the moment of checkout. */
export interface ShopOrderLine {
    productId: string;
    zendropProductId: number;
    /**
     * Shopify variant id. This is the field fulfilment actually needs: Zendrop
     * ships whatever variant the store order names, so an order that records
     * only the product would get a random size sent.
     */
    variantId: string | null;
    /** "Large / Black", kept so the order reads correctly after a re-sync. */
    variantTitle: string | null;
    name: string;
    image: string | null;
    unitPrice: number;
    quantity: number;
    lineTotal: number;
}

/**
 * A shop order.
 *
 * Deliberately its own table, with no relation to the delivery `orders` table
 * and no reference from any dispatch code. That separation IS the mechanism
 * that stops a shop purchase triggering an instant delivery: stock ships from
 * the supplier on a multi day estimate, so a shop order must never reach a
 * courier queue. There is no field here a dispatcher could read, and nothing
 * creates a delivery Order from one of these.
 *
 * Guest orders are the normal case, so there is no required userId: shopping
 * must work for someone who has never signed in. The row's uuid is the only
 * thing needed to look it up, which makes the id itself the capability token
 * for the confirmation page.
 */
@Entity("shop_orders")
@Index(["status", "createdAt"])
export class ShopOrder {
    @PrimaryGeneratedColumn("uuid")
    id: string;

    /** Short human readable code, shown to the customer and in support. */
    @Column({ type: "varchar", length: 20, unique: true })
    @Index()
    orderNumber: string;

    @Column({ type: "varchar", length: 200 })
    @Index()
    email: string;

    /** Set only when a signed in customer checks out. Guests leave it null. */
    @Column({ type: "uuid", nullable: true })
    userId: string | null;

    @Column({ type: "jsonb" })
    items: ShopOrderLine[];

    @Column({ type: "decimal", precision: 10, scale: 2 })
    subtotal: number;

    /**
     * What the destination added on top of the item prices.
     *
     * Zero for the US, whose shipping is already inside every retail price.
     * Elsewhere it is the quoted difference, so an order never ships below
     * its landed cost.
     */
    @Column({ type: "decimal", precision: 10, scale: 2, default: 0 })
    shippingTotal: number;

    /** Destination this order was priced for, ISO-3166-1 alpha-2. */
    @Column({ type: "varchar", length: 2, default: "US" })
    shippingCountry: string;

    @Column({ type: "decimal", precision: 10, scale: 2 })
    total: number;

    @Column({ type: "varchar", length: 3, default: "USD" })
    currency: string;

    @Column({ type: "enum", enum: ShopOrderStatus, default: ShopOrderStatus.AWAITING_PAYMENT })
    @Index()
    status: ShopOrderStatus;

    @Column({ type: "enum", enum: ShopFulfillmentStatus, default: ShopFulfillmentStatus.NOT_STARTED })
    fulfillmentStatus: ShopFulfillmentStatus;

    /** Stripe hosted Checkout session. Unique so a replayed webhook cannot double apply. */
    @Column({ type: "varchar", length: 255, nullable: true, unique: true })
    @Index()
    stripeSessionId: string | null;

    @Column({ type: "varchar", length: 255, nullable: true })
    stripePaymentIntentId: string | null;

    @Column({ type: "timestamp", nullable: true })
    paidAt: Date | null;

    /** Captured by Stripe Checkout, so we never hold card data or type an address. */
    @Column({ type: "jsonb", nullable: true })
    shippingAddress: Record<string, any> | null;

    /** Set once the paid order has been pushed to the Shopify bridge. */
    @Column({ type: "varchar", length: 100, nullable: true })
    shopifyOrderId: string | null;

    /**
     * Shopify's own order name, like "#1004".
     *
     * Kept because it is the ONLY handle Zendrop can be searched by: its
     * `get_orders` keyword filter matches the store's order number, not our
     * VD- code and not the Shopify numeric id. Without this the ingested
     * order cannot be found again.
     */
    @Column({ type: "varchar", length: 32, nullable: true })
    shopifyOrderName: string | null;

    @Column({ type: "integer", nullable: true })
    zendropOrderId: number | null;

    /** Zendrop's own label for the order, verbatim, for support and audit. */
    @Column({ type: "varchar", length: 32, nullable: true })
    zendropStatus: string | null;

    /**
     * What Zendrop actually charged to ship it.
     *
     * Recorded separately from the money the customer paid so a loss making
     * order is visible rather than inferred: retail minus this is the real
     * margin, and a supplier price rise shows up here first.
     */
    @Column({ type: "decimal", precision: 10, scale: 2, nullable: true })
    fulfillmentCost: number | null;

    /** Carrier tracking, as Zendrop reports it. Empty until the parcel moves. */
    @Column({ type: "jsonb", default: () => "'[]'::jsonb" })
    tracking: { number: string; carrier: string | null; url: string | null }[];

    @Column({ type: "timestamp", nullable: true })
    fulfilledAt: Date | null;

    @Column({ type: "text", nullable: true })
    fulfillmentError: string | null;

    @CreateDateColumn()
    createdAt: Date;

    @UpdateDateColumn()
    updatedAt: Date;
    /**
     * When we emailed this shopper about the basket they left. November 2026
     * had twenty abandoned checkouts and not one follow-up, so the column
     * exists to make sure we send once and only once.
     */
    @Column({ type: "timestamp", nullable: true })
    recoveryEmailSentAt: Date | null;

    @Column({ type: "integer", default: 0 })
    recoveryEmailCount: number;

}
