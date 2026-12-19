import {
    Entity,
    PrimaryGeneratedColumn,
    Column,
    CreateDateColumn,
    UpdateDateColumn,
    ManyToOne,
    OneToMany,
    JoinColumn,
    Index,
} from "typeorm";
import { User } from "./user";
import { PromoCode } from "./promo-code";
import { OrderStatusHistory } from "./order-status-history";

export enum OrderStatus {
    // Online (momo/card) orders start here and flip to PENDING only after the
    // payment is confirmed, so merchants never see unpaid orders.
    AWAITING_PAYMENT = "awaiting_payment",
    PENDING = "pending",

    // ── Concierge pickup ────────────────────────────────────────
    // For stores we are not partnered with. We buy the order on the store's
    // own site with our card, then a driver collects it from their curbside
    // counter. The customer's money is taken up front, like any other order;
    // what is different is that no driver is told about the job until the
    // store says it is packed, so nobody sits in a car park waiting.
    //
    // Paid, waiting for our team to place the order with the store.
    PENDING_CONCIERGE = "pending_concierge",
    // Placed with the store, waiting for them to pack it.
    ORDERED_AWAITING_PREP = "ordered_awaiting_prep",

    ACCEPTED = "accepted",
    PREPARING = "preparing",
    READY_FOR_PICKUP = "ready_for_pickup",
    READY_FOR_DELIVERY = "ready_for_delivery",
    DRIVER_ASSIGNED = "driver_assigned",
    PICKED_UP = "picked_up",
    IN_TRANSIT = "in_transit",
    DELIVERED = "delivered",
    COMPLETED = "completed",
    CANCELLED = "cancelled",
    REFUNDED = "refunded",
}

export enum OrderPaymentMethod {
    MOMO = "momo",
    CARD = "card",
    CASH = "cash",
    WALLET = "wallet",
}

export enum OrderPaymentStatus {
    PENDING = "pending",
    PAID = "paid",
    ESCROWED = "escrowed",
    SETTLED = "settled",
    REFUNDED = "refunded",
}

/**
 * How a packed concierge order is handed over.
 *
 * The three the brief names, and they are genuinely different errands for
 * the driver, which is why the app shows different instructions for each.
 */
/** How somebody proved a first, large order was really theirs. */
export enum ConciergeVerificationMethod {
    /** The billing zip on the card matched the one they gave. */
    BILLING_ZIP = "billing_zip",
    /** They read back a code sent to the email on the account. */
    EMAIL_OTP = "email_otp",
    /** Somebody rang them and they answered. */
    PHONE_CALL = "phone_call",
}

/**
 * What to do when the store does not have something the customer ordered.
 *
 * Asked at checkout rather than rung through at the counter: our buyer is on
 * a phone or a website with no way to reach the customer in the moment, and
 * guessing is how a vegan ends up with dairy.
 */
export enum SubstitutionPreference {
    /** Closest equivalent, same size and kind, at a similar price. */
    SUBSTITUTE = "substitute",
    /** Leave it out and refund that line. */
    REFUND = "refund",
}

export enum PickupHandoffType {
    CURBSIDE = "curbside",
    COUNTER = "counter",
    DRIVE_THRU = "drive_thru",
}

export enum DeliveryType {
    DELIVERY = "delivery",
    PICKUP = "pickup",
}

export enum OrderCancelledBy {
    CUSTOMER = "customer",
    MERCHANT = "merchant",
    DRIVER = "driver",
    SYSTEM = "system",
    ADMIN = "admin",
}

@Entity("orders")
export class Order {
    @PrimaryGeneratedColumn("uuid")
    id: string;

    @Column({ type: "varchar", length: 20, unique: true })
    orderNumber: string;

    @Column({ type: "uuid" })
    @Index()
    customerId: string;

    @Column({ type: "uuid" })
    @Index()
    merchantId: string;

    @Column({ type: "uuid", nullable: true })
    @Index()
    driverId: string | null;

    // ── Items Snapshot ──
    @Column({ type: "jsonb" })
    items: Array<{
        productId: string;
        productName: string;
        productImage: string | null;
        quantity: number;
        unitPrice: number;
        selectedOptions: Array<{
            customizationId: string;
            optionId: string;
            optionName: string;
            price: number;
        }> | null;
        itemTotal: number;
    }>;

    // ── Money ──
    @Column({ type: "varchar", length: 3, default: "GHS" })
    currency: string;

    @Column({ type: "decimal", precision: 12, scale: 2 })
    subtotal: number;

    @Column({ type: "decimal", precision: 10, scale: 2 })
    serviceFee: number;

    @Column({ type: "decimal", precision: 10, scale: 2, default: 0 })
    smallOrderFee: number;

    @Column({ type: "decimal", precision: 10, scale: 2 })
    commission: number;

    @Column({ type: "decimal", precision: 10, scale: 2, default: 0 })
    deliveryFee: number;

    @Column({ type: "decimal", precision: 10, scale: 2, default: 0 })
    discountAmount: number;

    // Payment processing fee the customer pays on card/momo (folded into
    // totalAmount so the receipt equals the charged amount). Zero for cash.
    @Column({ type: "decimal", precision: 10, scale: 2, default: 0 })
    processingFee: number;

    @Column({ type: "decimal", precision: 12, scale: 2 })
    totalAmount: number;

    @Column({ type: "decimal", precision: 12, scale: 2 })
    merchantEarnings: number;

    // ── Payment ──
    @Column({ type: "enum", enum: OrderPaymentMethod })
    paymentMethod: OrderPaymentMethod;

    @Column({ type: "enum", enum: OrderPaymentStatus, default: OrderPaymentStatus.PENDING })
    paymentStatus: OrderPaymentStatus;

    @Column({ type: "varchar", length: 255, nullable: true })
    paymentReference: string | null;

    // ── Delivery ──
    @Column({ type: "enum", enum: DeliveryType })
    deliveryType: DeliveryType;

    @Column({ type: "text", nullable: true })
    deliveryAddress: string | null;

    @Column({ type: "double precision", nullable: true })
    deliveryLat: number | null;

    @Column({ type: "double precision", nullable: true })
    deliveryLng: number | null;

    /**
     * Minimum vehicle tier this order's goods require (bike/car/suv/truck), computed at
     * checkout from the cart's dimensions and weight. Dispatch only offers the delivery
     * to drivers at this tier or above. Null = no requirement (legacy orders).
     */
    @Column({ type: "varchar", length: 20, nullable: true })
    requiredVehicleTier: string | null;

    // ── Pickup ──
    @Column({ type: "varchar", length: 6, nullable: true })
    pickupCode: string | null;

    @Column({ type: "varchar", length: 6, nullable: true })
    deliveryCode: string | null;

    // Customer opted into a delivery PIN at checkout (off by default, like ride codes).
    @Column({ type: "boolean", default: false })
    requireDeliveryCode: boolean;

    @Column({ type: "timestamp", nullable: true })
    pickupCodeVerifiedAt: Date | null;

    @Column({ type: "timestamp", nullable: true })
    deliveryCodeVerifiedAt: Date | null;

    // ── Driver-merchant handshake (delivery orders) ──
    // 4-digit code shown on the driver's app; the merchant enters/scans it at the
    // counter before the order can move to in-transit.
    @Column({ type: "varchar", length: 4, nullable: true })
    driverPickupCode: string | null;

    @Column({ type: "timestamp", nullable: true })
    driverPickupVerifiedAt: Date | null;

    // Proof-of-delivery photo captured by the driver at drop-off.
    @Column({ type: "varchar", nullable: true })
    podPhotoUrl: string | null;

    // ── Concierge pickup ──
    // Only set on orders from a concierge_pickup store. Kept on the order
    // rather than read back off the merchant, because a store can be
    // re-tagged and an order's pickup facts must not change under it.

    /**
     * Agreed delivery window. A concierge order cannot promise a 30 minute
     * ETA: we have to buy it, the store has to pack it, and only then does a
     * driver set off. The customer picks a two hour slot instead.
     */
    @Column({ type: "timestamptz", nullable: true })
    deliveryWindowStart: Date | null;

    @Column({ type: "timestamptz", nullable: true })
    deliveryWindowEnd: Date | null;

    /** The store's own order number. What the driver quotes at the counter. */
    @Column({ type: "varchar", length: 60, nullable: true })
    conciergeConfirmationCode: string | null;

    /** The name the store has the order under, e.g. "VeloDash - Solomon". */
    @Column({ type: "varchar", length: 120, nullable: true })
    conciergePickupName: string | null;

    /** "Curbside bay 4", "inside pickup shelf", and so on. */
    @Column({ type: "text", nullable: true })
    conciergePickupInstructions: string | null;

    /**
     * Where in the shop the driver actually collects.
     *
     * A separate field from the free-text instructions because the driver's
     * screen has to branch on it: pulling into a numbered bay, walking to a
     * shelf and sitting in a drive-thru lane are three different jobs, and a
     * sentence of prose cannot be read by the app to tell them apart.
     */
    @Column({ type: "enum", enum: PickupHandoffType, nullable: true })
    conciergeHandoffType: PickupHandoffType | null;

    /**
     * Zip of the store, not the customer. Dispatch matches drivers against
     * this so nobody drives across a city to reach the pickup.
     */
    @Column({ type: "varchar", length: 12, nullable: true })
    @Index()
    storeZipCode: string | null;

    @Column({ type: "text", nullable: true })
    storeAddress: string | null;

    /**
     * What the customer wants done about anything the store is out of.
     *
     * Null on an ordinary order, where the merchant picks their own stock and
     * the question does not arise.
     */
    @Column({ type: "enum", enum: SubstitutionPreference, nullable: true })
    substitutionPreference: SubstitutionPreference | null;

    /** The customer's own words about swaps, e.g. "no nuts, any brand of rice". */
    @Column({ type: "text", nullable: true })
    substitutionNote: string | null;

    /**
     * What the store actually charged us.
     *
     * Typed in by whoever bought it, so the gap between the shelf price we
     * quoted and the till is visible per order rather than only in a monthly
     * total. This is the number that says whether the markup is working.
     */
    @Column({ type: "decimal", precision: 10, scale: 2, nullable: true })
    conciergeStoreTotalPaid: number | null;

    /**
     * When the store said it would be packed.
     *
     * Their estimate, not ours, and only a guide: the job is still released
     * by hand when the store actually says it is ready. Shown on the queue so
     * the desk knows which card to look at next.
     */
    @Column({ type: "timestamptz", nullable: true })
    conciergeEstimatedReadyAt: Date | null;

    /**
     * How much of this order has been refunded without cancelling it.
     *
     * The store was out of two things, we bought the rest, and the customer
     * is owed the difference. A full refund is a different thing and sets the
     * status instead, which is why this is a running total and not a flag.
     */
    @Column({ type: "decimal", precision: 10, scale: 2, default: 0 })
    partialRefundTotal: number;

    /**
     * The desk's own note on this order, never shown to the customer.
     *
     * "Store said 20 minutes", "used the Hollywood login", "second attempt,
     * first card declined". The order history records what happened to the
     * order; this records what the person handling it needs the next person
     * to know.
     */
    @Column({ type: "text", nullable: true })
    conciergeStaffNote: string | null;

    /**
     * A first order, for a lot of money, that nobody has checked yet.
     *
     * Every other order on this platform spends the merchant's stock. A
     * concierge order spends our own money at a till before anyone has met
     * the customer, so a large first one is held until somebody confirms it
     * is real. Set at checkout; cleared by hand.
     */
    @Column({ type: "boolean", default: false })
    @Index()
    conciergeVerificationRequired: boolean;

    @Column({ type: "timestamp", nullable: true })
    conciergeVerifiedAt: Date | null;

    @Column({ type: "uuid", nullable: true })
    conciergeVerifiedBy: string | null;

    @Column({ type: "enum", enum: ConciergeVerificationMethod, nullable: true })
    conciergeVerificationMethod: ConciergeVerificationMethod | null;

    /** When our team placed the order with the store. */
    @Column({ type: "timestamp", nullable: true })
    conciergeOrderedAt: Date | null;

    /**
     * When nobody had claimed the job long enough that we told the team.
     *
     * Set once, so the alert does not repeat every minute for the same order.
     * The window is already running by this point: the shopping is bought and
     * sitting on a shelf, so a job nobody takes is a refund, not a delay.
     */
    @Column({ type: "timestamp", nullable: true })
    conciergeUnclaimedAlertAt: Date | null;

    /**
     * When the team widened the search and raised the pay to get it moved.
     *
     * Set, the job drops the local driver's head start and reaches the whole
     * sorting area at once.
     */
    @Column({ type: "timestamp", nullable: true })
    conciergeDispatchBoostedAt: Date | null;

    /** Added to the driver's pay when the job was boosted. */
    @Column({ type: "decimal", precision: 10, scale: 2, default: 0 })
    conciergeDispatchBoost: number;

    /**
     * When the driver said they were at the store.
     *
     * A curbside order is collected by whoever placed it checking in, and the
     * order was placed on our account, not the driver's. So the driver says
     * they are in the stall and the desk does the checking in: without this
     * the driver sits in a numbered bay that nobody has been told about.
     */
    @Column({ type: "timestamp", nullable: true })
    conciergeArrivedAt: Date | null;

    /** Which bay they parked in, which is what the store asks for. */
    @Column({ type: "varchar", length: 20, nullable: true })
    conciergeStallNumber: string | null;

    /** When the desk confirmed it had told the store they were there. */
    @Column({ type: "timestamp", nullable: true })
    conciergeCheckedInAt: Date | null;

    /** When a driver told us the store was not ready for them. */
    @Column({ type: "timestamp", nullable: true })
    conciergeStoreDelayReportedAt: Date | null;

    /** What the driver said the store told them. */
    @Column({ type: "text", nullable: true })
    conciergeStoreDelayNote: string | null;

    // ── Status ──
    @Column({ type: "enum", enum: OrderStatus, default: OrderStatus.PENDING })
    @Index()
    status: OrderStatus;

    @Column({ type: "enum", enum: OrderCancelledBy, nullable: true })
    cancelledBy: OrderCancelledBy | null;

    @Column({ type: "text", nullable: true })
    cancellationReason: string | null;

    // ── Promo ──
    @Column({ type: "uuid", nullable: true })
    promoCodeId: string | null;

    // ── Notes ──
    @Column({ type: "text", nullable: true })
    customerNote: string | null;

    @Column({ type: "text", nullable: true })
    merchantNote: string | null;

    // ── Timestamps ──
    @CreateDateColumn()
    createdAt: Date;

    @Column({ type: "timestamp", nullable: true })
    acceptedAt: Date | null;

    @Column({ type: "timestamp", nullable: true })
    preparingAt: Date | null;

    @Column({ type: "timestamp", nullable: true })
    readyAt: Date | null;

    @Column({ type: "timestamp", nullable: true })
    pickedUpAt: Date | null;

    @Column({ type: "timestamp", nullable: true })
    deliveredAt: Date | null;

    @Column({ type: "timestamp", nullable: true })
    completedAt: Date | null;

    @Column({ type: "timestamp", nullable: true })
    cancelledAt: Date | null;

    @UpdateDateColumn()
    updatedAt: Date;

    // ── Relations ──
    @ManyToOne(() => User, { onDelete: "CASCADE" })
    @JoinColumn({ name: "customerId" })
    customer: User;

    @ManyToOne(() => User)
    @JoinColumn({ name: "merchantId" })
    merchant: User;

    @ManyToOne(() => User, { nullable: true })
    @JoinColumn({ name: "driverId" })
    driver: User | null;

    @ManyToOne(() => PromoCode, { nullable: true })
    @JoinColumn({ name: "promoCodeId" })
    promoCode: PromoCode | null;

    @OneToMany(() => OrderStatusHistory, (h: OrderStatusHistory) => h.order, { cascade: true })
    statusHistory: OrderStatusHistory[];
}
