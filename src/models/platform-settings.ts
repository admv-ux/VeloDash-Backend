import {
    Entity,
    PrimaryGeneratedColumn,
    Column,
    UpdateDateColumn,
} from "typeorm";

@Entity("platform_settings")
export class PlatformSettings {
    @PrimaryGeneratedColumn("uuid")
    id: string;

    // length 8 so the global "DEFAULT" fallback row fits (varchar(3) made its
    // insert fail on every boot, which aborted ALL seed scripts after it)
    @Column({ type: "varchar", length: 8, unique: true })
    country: string; // ISO 3166-1 alpha-2 ('GH','NG','US','CA') or 'DEFAULT'

    @Column({ type: "varchar", length: 3 })
    currency: string; // 'GHS','NGN','INR','USD','CAD','EUR'

    // ── Order / Delivery ────────────────────────────────────────────

    @Column({ type: "decimal", precision: 10, scale: 2 })
    minimumOrderValue: number;

    /** Merchant commission on order subtotal (%) - merchant keeps (100 - this) */
    @Column({ type: "decimal", precision: 5, scale: 2, default: 15.00 })
    defaultCommissionRate: number;

    /** Customer-facing service fee rate on subtotal (%) */
    @Column({ type: "decimal", precision: 5, scale: 2, default: 5.00 })
    defaultServiceFeeRate: number;

    /** Max service fee cap (absolute value in local currency) */
    @Column({ type: "decimal", precision: 10, scale: 2, default: 4.99 })
    serviceFeeMaxCap: number;

    /** Small order fee (charged when subtotal < smallOrderThreshold) */
    @Column({ type: "decimal", precision: 10, scale: 2, default: 2.99 })
    smallOrderFee: number;

    /** Subtotal threshold below which smallOrderFee is applied */
    @Column({ type: "decimal", precision: 10, scale: 2, default: 15.00 })
    smallOrderThreshold: number;

    /**
     * Minimum basket at a concierge store, where it applies instead of
     * minimumOrderValue.
     *
     * Higher than an ordinary order on purpose: we buy these with our own
     * card and send a driver across a city for them, so a ten dollar basket
     * costs more to serve than it earns.
     */
    @Column({ type: "decimal", precision: 10, scale: 2, default: 30.00 })
    conciergeMinimumOrder: number;

    /**
     * Above this, a customer's first concierge order waits for somebody to
     * confirm it is real before we spend our own money at a till. Zero turns
     * the hold off.
     */
    @Column({ type: "decimal", precision: 10, scale: 2, default: 120.00 })
    conciergeVerifyFirstOrderOver: number;

    @Column({ type: "decimal", precision: 5, scale: 2, default: 10.00 })
    defaultPickupFeeRate: number;

    /** Delivery base fee (flat amount added to every delivery) */
    @Column({ type: "decimal", precision: 10, scale: 2 })
    deliveryBaseFee: number;

    /** Delivery distance fee (per km in local currency) */
    @Column({ type: "decimal", precision: 10, scale: 2 })
    deliveryPerKmFee: number;

    /** Driver payout as % of delivery fee (rest is platform) */
    @Column({ type: "decimal", precision: 5, scale: 2, default: 75.00 })
    driverDeliveryFeeShare: number;

    // ── Rides ───────────────────────────────────────────────────────

    /** Platform commission on ride fare (%) - driver keeps (100 - this) */
    @Column({ type: "decimal", precision: 5, scale: 2, default: 15.00 })
    rideCommissionRate: number;

    /** Flat rider service fee added on top of ride fare */
    @Column({ type: "decimal", precision: 10, scale: 2, default: 1.99 })
    riderServiceFee: number;

    /** Max surge multiplier allowed */
    @Column({ type: "decimal", precision: 3, scale: 2, default: 2.50 })
    maxSurgeMultiplier: number;

    // ── Cash settlement / tax ───────────────────────────────────────

    /**
     * Withholding tax on the driver's gross share of a CASH job (%), held in a tax
     * escrow ledger for remittance. 0 disables withholding for the market.
     */
    @Column({ type: "decimal", precision: 5, scale: 2, default: 5.00 })
    whtRate: number;

    /**
     * How far a driver's wallet may go negative from cash-job commission + WHT debt
     * before they are blocked from accepting further cash jobs (local currency units).
     */
    @Column({ type: "decimal", precision: 10, scale: 2, default: 100.00 })
    cashDebtCap: number;

    /** VAT applied to the platform commission (%), recorded for remittance (Nigeria: 7.5). */
    @Column({ type: "decimal", precision: 5, scale: 2, default: 0.00 })
    vatOnCommissionRate: number;

    // ── Delivery ride (when delivery driver is booked alongside an order) ─

    @Column({ type: "decimal", precision: 5, scale: 2, default: 40.00 })
    deliveryTotalCommissionRate: number;

    @Column({ type: "decimal", precision: 5, scale: 2, default: 50.00 })
    deliveryRidePortionRate: number;

    @Column({ type: "decimal", precision: 5, scale: 2, default: 50.00 })
    deliveryServicePortionRate: number;

    // ── Services / Bookings ─────────────────────────────────────────

    /** Platform commission on service booking (%) - provider keeps (100 - this) */
    @Column({ type: "decimal", precision: 5, scale: 2, default: 15.00 })
    serviceCommissionRate: number;

    /** Customer booking fee (0 = free to book) */
    @Column({ type: "decimal", precision: 10, scale: 2, default: 0.00 })
    serviceBookingFee: number;

    /** Customer booking fee as a % of the service price (combines with the fixed fee) */
    @Column({ type: "decimal", precision: 5, scale: 2, default: 0.00 })
    serviceBookingFeeRate: number;

    /** Platform-set out-call travel rates (USD), converted to the local currency
     *  at booking time. Providers no longer set their own travel fees. */
    @Column({ type: "decimal", precision: 6, scale: 2, default: 0.65 })
    serviceTravelPerKmUsd: number;

    @Column({ type: "decimal", precision: 6, scale: 2, default: 0.20 })
    serviceTravelPerMinUsd: number;

    /** Late cancellation fee (after cancellation window) */
    @Column({ type: "decimal", precision: 10, scale: 2, default: 5.00 })
    lateCancellationFee: number;

    /** Late cancellation fee upper bound */
    @Column({ type: "decimal", precision: 10, scale: 2, default: 10.00 })
    lateCancellationFeeMax: number;

    /** Cancellation window in minutes before scheduled service */
    @Column({ type: "integer", default: 60 })
    cancellationWindowMinutes: number;

    // ── General ─────────────────────────────────────────────────────

    // Referrer reward: credited to the inviter when the referee's first ride/order completes.
    @Column({ type: "decimal", precision: 10, scale: 2, default: 5.00 })
    referralRewardAmount: number;

    // Referee reward: credited to the new user at signup when they enter a valid code.
    @Column({ type: "decimal", precision: 10, scale: 2, default: 10.00 })
    referralRefereeReward: number;

    // Partner referral: paid to BOTH sides when a referred driver or merchant
    // completes `partnerReferralThreshold` trips or orders. Worth more than the
    // customer reward because onboarding a working partner is worth more.
    @Column({ type: "decimal", precision: 10, scale: 2, default: 25.00 })
    partnerReferralRewardAmount: number;

    @Column({ type: "integer", default: 10 })
    partnerReferralThreshold: number;

    // Shop: which destinations checkout will accept, as ISO 3166-1 alpha-2,
    // comma separated.
    //
    // Chosen for dependable street addressing and postcodes, then confirmed
    // against real Zendrop quotes on 2026-11-22: all of these returned a
    // shipping option for the main supplier. Markets that rely on digital or
    // descriptive addressing are left out on purpose, because a dropshipped
    // parcel with an address a courier cannot find is a refund.
    //
    // Pricing per destination is handled at checkout, not here: retail prices
    // carry US shipping, and ShippingQuoteService charges the difference for
    // anywhere dearer. Several of these are CHEAPER than the US, so they cost
    // the shopper nothing extra. A product that cannot reach a destination at
    // all, which is every US-supplier item, is refused per basket rather than
    // by removing the country.
    @Column({
        type: "varchar",
        length: 500,
        default: "US,CA,GB,IE,AU,NZ,DE,FR,NL,BE,AT,CH,ES,IT,PT,SE,DK,NO,FI,PL,CZ,JP,SG,KR,HK,AE,IL",
    })
    shopAllowedCountries: string;

    /**
     * Where a merchant may list goods of their own.
     *
     * Everywhere else the marketplace is stocked by us: shipped from our own
     * supply, or bought from a chain by the concierge desk. A shop listing its
     * own goods there would put items on the shelf that nothing can collect.
     * Those countries get Apply to Sell on the customer side instead.
     */
    @Column({
        type: "varchar",
        length: 500,
        default: "GH,NG,KE,ZA,TZ,UG,BJ,BF,CM,CI,GA,GN,GW,LR,ML,NE,SN,SL,TG",
    })
    merchantCountries: string;

    @Column({ type: "integer", default: 10 })
    leaderboardLimit: number;

    // Local sales tax rate (percent) applied to the order subtotal at checkout.
    @Column({ type: "decimal", precision: 5, scale: 2, default: 0 })
    taxRate: number;

    // Units of this country's currency per 1 USD. Used to convert a charge to
    // USD when the payment gateway account does not support the local currency
    // (e.g. NGN carts on a Ghana Paystack integration). Admin-editable.
    @Column({ type: "decimal", precision: 12, scale: 4, default: 1 })
    usdExchangeRate: number;

    // Payment processing fee passed on to the customer as a visible line item on
    // card/momo checkouts, so the displayed total equals the amount charged.
    // Total fee = subtotal * rate% + fixed. Zero for cash/wallet.
    @Column({ type: "decimal", precision: 5, scale: 2, default: 0 })
    paymentProcessingFeeRate: number;

    @Column({ type: "decimal", precision: 10, scale: 2, default: 0 })
    paymentProcessingFeeFixed: number;

    // ── Shop (Zendrop catalogue) pricing policy ───────────────────────
    //
    // selling price = (product + shipping + duties + card fees) x multiplier.
    // Product and shipping come from Zendrop per item; these three are the
    // parts we decide, kept here so they can be changed without a deploy.
    // Changing one does not move any price until the catalogue is repriced
    // from the admin, because prices are stored on the product rows.

    /** Customs and import duties set aside, as a percent of goods + freight. */
    @Column({ type: "decimal", precision: 5, scale: 2, default: 0 })
    shopDutyRate: number;

    /**
     * What the card processor keeps, as a percent of the selling price.
     * Defaults to 4.4: Stripe's 2.9% domestic card rate plus the 1.5% for an
     * international card, which most orders to 27 countries will be.
     */
    @Column({ type: "decimal", precision: 5, scale: 2, default: 4.4 })
    shopProcessingFeeRate: number;

    /** What the card processor keeps per transaction, flat, in USD. */
    @Column({ type: "decimal", precision: 10, scale: 2, default: 0.3 })
    shopProcessingFeeFixed: number;

    /**
     * Freight we refuse to carry. Zendrop quotes shipping per product and for
     * bulky goods it can dwarf the item: a 36 dollar gaming chair quoted at
     * 1,010.88 to ship priced out at 1,850.99. Above this cap, or above the
     * ratio once freight is more than postage, the product is held back
     * rather than listed at a price nobody would pay.
     */
    @Column({ type: "decimal", precision: 10, scale: 2, default: 50 })
    shopMaxShippingUsd: number;

    @Column({ type: "decimal", precision: 5, scale: 2, default: 4 })
    shopMaxShippingRatio: number;

    @Column({ type: "boolean", default: false })
    isGlobalSurgeActive: boolean;

    @Column({ type: "decimal", precision: 5, scale: 2, default: 1.00 })
    globalSurgeMultiplier: number;

    @Column({ type: "boolean", default: true })
    ridesEnabled: boolean;

    @Column({ type: "boolean", default: true })
    deliveryEnabled: boolean;

    /**
     * The contact a concierge order is placed under at the store.
     *
     * It has to be ours, not the customer's: the store's "your order is
     * ready" text is what tells the desk to release the job to drivers, and
     * if it goes to the customer we never hear it. It is also what the driver
     * gives at the counter, so it is read far more often than it is changed.
     */
    @Column({ type: "varchar", length: 255, default: "orders@shopvelodash.com" })
    conciergeContactEmail: string;

    @Column({ type: "varchar", length: 32, nullable: true })
    conciergeContactPhone: string | null;

    /**
     * Stripe Identity is billed per verification: a document check plus an
     * ID-number check on every attempt. It is OFF by default because it is a
     * pure cost with no revenue behind it, and because November 2026 showed
     * what an always-on default costs when nothing caps it.
     */
    @Column({ type: "boolean", default: false })
    identityVerificationEnabled: boolean;

    /**
     * Which roles are asked to verify when it IS on. Buyers are absent on
     * purpose: they hand us money, they are not handed any, so a document and
     * selfie check buys us nothing and cost roughly half of the November bill.
     */
    @Column({ type: "varchar", length: 120, default: "driver,merchant" })
    identityVerificationRoles: string;

    /**
     * Hard ceiling on verifications started per calendar day, across everyone.
     * A spend cap, not a rate limit: it is the thing that makes a runaway
     * loop or an abused endpoint cost tens of dollars instead of thousands.
     */
    @Column({ type: "integer", default: 50 })
    identityVerificationDailyCap: number;

    /**
     * Emailing someone about the basket they left is outward-facing, so it
     * ships off and an operator turns it on once they are happy with the
     * wording. Off also means a test import cannot mail real shoppers.
     */
    @Column({ type: "boolean", default: false })
    shopBasketRecoveryEnabled: boolean;

    /** How long to wait before the nudge. Too soon reads as surveillance. */
    @Column({ type: "integer", default: 60 })
    shopBasketRecoveryDelayMinutes: number;

    /**
     * Whether the storefront asks for an email in exchange for a first order
     * discount. Off by default: a signup box that promises a code nobody has
     * created in Stripe is worse than no box at all.
     */
    @Column({ type: "boolean", default: false })
    shopEmailCaptureEnabled: boolean;

    /**
     * The promotion code, exactly as it was created in Stripe. It is emailed
     * to whoever signs up and never rendered on the page, so the address has
     * to be real before the code is worth anything.
     */
    @Column({ type: "varchar", length: 60, default: "" })
    shopWelcomeDiscountCode: string;

    /** What the offer is called on the page, for example "10% off your first order". */
    @Column({ type: "varchar", length: 120, default: "10% off your first order" })
    shopWelcomeDiscountLabel: string;

    /**
     * Whether the storefront offers a deals and discounts list at all.
     *
     * On by default, and deliberately separate from the discount code above:
     * somebody who asks to hear about deals has asked, which is the whole
     * difference between this and a recovery email. It is never required to
     * buy anything, so turning it off only removes a box.
     */
    @Column({ type: "boolean", default: true })
    shopDealsSignupEnabled: boolean;

    /** What that box is called. */
    @Column({ type: "varchar", length: 120, default: "Exclusive deals and discounts" })
    shopDealsSignupLabel: string;

    /**
     * A mark for each concierge chain, keyed by chain slug.
     *
     * One place to set all of them, because a storefront is created per zip
     * and there will be far more storefronts than chains: a Walmart in
     * Apopka and a Walmart in Burbank are different shops and the same
     * logo. A storefront may still override it on its own row, which is what
     * a franchise with its own sign needs.
     *
     * JSON rather than a table because it is a lookup the admin edits as one
     * list and nothing ever joins against it.
     */
    @Column({ type: "jsonb", default: () => "'{}'::jsonb" })
    conciergeChainLogos: Record<string, string>;

    /**
     * The patches a driver works, as [{ city, state, zips }].
     *
     * Two storefronts in one of these count as near each other whatever
     * their zips, which is the only way greater Orlando works: the postal
     * service splits it across 327xx and 328xx, so restaurants on North
     * Orange Blossom Trail were invisible eight miles away in Apopka.
     *
     * Empty means "use the five cities in config", so an accidental clear
     * does not close the map.
     */
    @Column({ type: "jsonb", default: () => "'[]'::jsonb" })
    conciergeServiceAreas: Array<{ city: string; state: string; zips: string[] }>;

    /**
     * One picture per item, reused by every branch that sells it.
     *
     * A scraped menu almost never carries a usable photo, and a Big Mac is
     * the same Big Mac in Apopka and in Burbank, so the picture belongs to
     * the item and not to the storefront. Keyed "<chainSlug>/<item>", or
     * "*\/<item>" for something every chain sells under the same name.
     */
    @Column({ type: "jsonb", default: () => "'{}'::jsonb" })
    conciergeItemImages: Record<string, string>;

    @Column({ type: "boolean", default: true })
    isActive: boolean;

    @UpdateDateColumn()
    updatedAt: Date;
}
