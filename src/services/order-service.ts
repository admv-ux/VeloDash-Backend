import { FindOptionsWhere } from "typeorm";
import { AppDataSource } from "../db/data-source";
import { Order, OrderStatus, OrderPaymentMethod, OrderPaymentStatus, DeliveryType, OrderCancelledBy, SubstitutionPreference } from "../models/order";
import { OrderStatusHistory } from "../models/order-status-history";
import { Cart } from "../models/cart";
import { CartItem } from "../models/cart-item";
import { Product } from "../models/product";
import { computeRequiredVehicleTier, tierRank } from "../utils/vehicle-tier";
import { assessConciergeCapacity, type CapacityVerdict } from "../config/concierge-capacity";
import { User } from "../models/user";
import { PlatformSettings } from "../models/platform-settings";
import { MerchantProfile, FulfillmentType } from "../models/merchant-profile";
import { MerchantStats } from "../models/merchant-stats";
import { WalletService } from "./wallet-service";
import { PromoCode, PromoApplicableTo } from "../models/promo-code";
import { CartService } from "./cart-service";
import { ProductService } from "./product-service";
import { DeliveryFeeService, DeliveryFeeResult } from "./delivery-fee-service";
import { PickupCodeService } from "./pickup-code-service";
import { PaymentService } from "./payment/payment-service";
import { NotificationService } from "./notification-service";
import { NotificationType } from "../models/notification";
import { PaymentRecordStatus } from "../models/payment";
import { redis } from "../utils/redis";
import { createServiceLogger } from "../utils/logger";
import { conciergeService, formatWindowRange } from "./concierge-service";
import { orderEventsTotal, cartEventsTotal } from "../utils/metrics";
import { formatCurrency, currencyForCountry, processingFeeFor } from "../utils/currency";
import { isAfricanCountry } from "./payment/payment-provider-registry";
import { emitOrderEvent } from "../socket-gateway";
import { v4 as uuidv4 } from "uuid";
import { In, LessThan } from "typeorm";

const log = createServiceLogger("OrderService");

// Redis keys
const ORDER_LOCK_KEY = (orderId: string) => `order:lock:${orderId}`;
const ORDER_LOCK_TTL = 30; // seconds

// ── Input Types ─────────────────────────────────────────────────────

export interface OrderQuoteInput {
    deliveryType: DeliveryType;
    deliveryLat?: number;
    deliveryLng?: number;
    deliveryAddress?: string;
    promoCode?: string;
}

export interface OrderQuoteResult {
    subtotal: number;
    serviceFee: number;
    smallOrderFee: number;
    commission: number;
    deliveryFee: number;
    tax: number;
    discount: number;
    /** Gateway (card/momo) processing fee the customer pays; 0 for cash. */
    processingFee: number;
    totalAmount: number;
    merchantEarnings: number;
    currency: string;
    estimatedDeliveryMin: number | null;
    promoApplied: boolean;
    promoCodeId: string | null;
    /**
     * Whether this basket fits in a car. Null for an ordinary merchant, where
     * the measured dimensions already answer it.
     */
    capacity: CapacityVerdict | null;
}

export interface CheckoutInput {
    deliveryType: DeliveryType;
    deliveryAddress?: string;
    deliveryLat?: number;
    deliveryLng?: number;
    paymentMethod: OrderPaymentMethod;
    promoCode?: string;
    customerNote?: string;
    phoneNumber?: string;
    /** Ignored for deliveries: the delivery PIN is always required there. */
    requireDeliveryCode?: boolean;

    /**
     * The two hour slot the customer picked, ISO-8601. Required by stores on
     * concierge pickup and ignored everywhere else, because only those
     * orders have to wait on us buying them and the store packing them.
     */
    deliveryWindowStart?: string;
    deliveryWindowEnd?: string;

    /**
     * What to do about anything the store turns out not to have. Concierge
     * only: an ordinary merchant picks from their own stock.
     */
    substitutionPreference?: SubstitutionPreference;
    substitutionNote?: string;

    /**
     * Set only by the website, where the shopper pays on a page rather than
     * in the app. Sends the card charge through Stripe hosted Checkout in
     * the order's own currency instead of the app's Paystack redirect.
     */
    hostedCheckout?: { successUrl: string; cancelUrl: string; description?: string };
}

export interface CheckoutResult {
    order: Order;
    payment: {
        reference: string;
        authorizationUrl?: string;
        clientSecret?: string;
        status: string;
    } | null;
}

// ── Service ─────────────────────────────────────────────────────────

export class OrderService {
    private orderRepo = AppDataSource.getRepository(Order);
    private historyRepo = AppDataSource.getRepository(OrderStatusHistory);
    private userRepo = AppDataSource.getRepository(User);
    private settingsRepo = AppDataSource.getRepository(PlatformSettings);
    private merchantRepo = AppDataSource.getRepository(MerchantProfile);
    private promoRepo = AppDataSource.getRepository(PromoCode);
    private statsRepo = AppDataSource.getRepository(MerchantStats);
    private walletService = new WalletService();

    private cartService = new CartService();
    private productService = new ProductService();
    private deliveryFeeService = new DeliveryFeeService();
    private pickupCodeService = new PickupCodeService();
    private paymentService = new PaymentService();
    private notificationService = new NotificationService();

    // ── Quote ───────────────────────────────────────────────────────

    /**
     * Generate a price breakdown (quote) for the user's current cart.
     * Does NOT create an order - just returns what checkout would cost.
     */
    async getQuote(userId: string, input: OrderQuoteInput): Promise<OrderQuoteResult> {
        // 1. Load cart
        const cart = await this.cartService.getCartForCheckout(userId);
        if (!cart || !cart.items || cart.items.length === 0) {
            throw new Error("Cart is empty");
        }

        if (!cart.merchantId) {
            throw new Error("Cart has no merchant");
        }

        // 2. Resolve country/currency from the MERCHANT (products are priced in the
        // merchant's currency; fees and tax follow the merchant's market).
        const user = await this.userRepo.findOne({ where: { id: userId } });
        if (!user) throw new Error("User not found");
        const merchantUser = await this.userRepo.findOne({ where: { id: cart.merchantId } });

        const country = merchantUser?.country || user.country || "GH";
        const settings = await this.getSettings(country);
        const currency = settings?.currency || currencyForCountry(country);

        // 3. Calculate subtotal from cart items
        const subtotal = cart.items.reduce((sum, item) => sum + Number(item.itemTotal), 0);

        // 4. Check minimum order value.
        //
        // A concierge store has its own, higher, floor. We buy that basket on
        // our own card and send a driver across a city for it, so a small one
        // costs more to serve than it earns.
        const storeForMov = await this.merchantRepo.findOne({
            where: { userId: cart.merchantId },
        });
        const isConciergeStore =
            storeForMov?.fulfillmentType === FulfillmentType.CONCIERGE_PICKUP;
        const mov = isConciergeStore
            ? Number(settings?.conciergeMinimumOrder ?? 30)
            : settings
                ? Number(settings.minimumOrderValue)
                : 0;
        if (subtotal < mov) {
            throw new Error(
                JSON.stringify({
                    type: "BELOW_MOV",
                    message: `Add ${formatCurrency(mov - subtotal, currency)} more to place your order`,
                    minimumOrderValue: mov,
                    currentSubtotal: subtotal,
                    remainingAmount: Math.round((mov - subtotal) * 100) / 100,
                })
            );
        }

        // 5. Get merchant rates (override or platform default)
        const merchant = await this.merchantRepo.findOne({
            where: { userId: cart.merchantId },
        });
        // Marketplace orders use the DEFAULT commission (15%). serviceCommissionRate
        // (10%) applies to service bookings only; reading it here silently cut order
        // commissions to 10%.
        const commissionRate = this.getRate(merchant?.commissionRate, settings?.defaultCommissionRate, 15) / 100;
        const serviceFeeRate = this.getRate(merchant?.serviceFeeRate, settings?.defaultServiceFeeRate, 5) / 100;

        // 6. Calculate fees
        const commission = Math.round(subtotal * commissionRate * 100) / 100;
        let serviceFee = Math.round(subtotal * serviceFeeRate * 100) / 100;

        // Cap service fee
        const serviceFeeMaxCap = settings ? Number(settings.serviceFeeMaxCap) : 4.99;
        if (serviceFeeMaxCap > 0 && serviceFee > serviceFeeMaxCap) {
            serviceFee = serviceFeeMaxCap;
        }

        // Small order fee
        const smallOrderThreshold = settings ? Number(settings.smallOrderThreshold) : 15;
        const smallOrderFeeAmount = settings ? Number(settings.smallOrderFee) : 2.99;
        const smallOrderFee = subtotal < smallOrderThreshold
            ? Math.round(smallOrderFeeAmount * 100) / 100
            : 0;

        // 7. Delivery fee (only for delivery type)
        let deliveryFee = 0;
        let estimatedDeliveryMin: number | null = null;

        if (input.deliveryType === DeliveryType.DELIVERY) {
            if (!input.deliveryLat || !input.deliveryLng) {
                throw new Error("Delivery latitude and longitude are required for delivery orders");
            }

            // A delivery-fee failure must never wipe the rest of the quote (subtotal,
            // service fee, total). If it fails for any reason, fall back to a 0 fee and
            // keep the quote usable; the failure is logged for follow-up.
            try {
                const feeResult = await this.deliveryFeeService.calculateDeliveryFee(
                    cart.merchantId,
                    input.deliveryLat,
                    input.deliveryLng,
                    country
                );
                deliveryFee = feeResult.deliveryFee;
                estimatedDeliveryMin = feeResult.estimatedDeliveryMin;
            } catch (err) {
                log.warn("Delivery fee calculation failed; defaulting to 0", {
                    merchantId: cart.merchantId,
                    error: (err as Error).message,
                });
                deliveryFee = 0;
            }
        }

        // 8. Promo code discount
        let discount = 0;
        let promoApplied = false;
        let promoCodeId: string | null = null;
        // A free-delivery waiver reduces the delivery fee, not the taxable items, so
        // it must not lower the sales-tax base.
        let isDeliveryWaiver = false;

        if (input.promoCode) {
            const promoResult = await this.applyPromoCode(
                input.promoCode,
                subtotal,
                cart.merchantId,
                deliveryFee,
                merchant?.category ?? null
            );
            if (promoResult) {
                discount = promoResult.discount;
                promoApplied = true;
                promoCodeId = promoResult.promoCodeId;
                isDeliveryWaiver = promoResult.isDeliveryWaiver;
            }
        }

        // 9. Local sales tax on the (item-)discounted subtotal. A delivery waiver does
        // not reduce the taxable subtotal.
        const taxRate = settings ? Number(settings.taxRate) || 0 : 0;
        const taxableDiscount = isDeliveryWaiver ? 0 : discount;
        const tax = Math.round((subtotal - taxableDiscount) * (taxRate / 100) * 100) / 100;

        // 10. Total & merchant earnings
        const totalAmount = Math.round((subtotal + serviceFee + smallOrderFee + deliveryFee + tax - discount) * 100) / 100;
        const merchantEarnings = Math.round((subtotal - commission) * 100) / 100;

        // Gateway processing fee the customer pays on card/momo (shown as a line
        // so the displayed total equals the charge). Zero for cash.
        const processingFee = processingFeeFor(totalAmount, settings?.paymentProcessingFeeRate, settings?.paymentProcessingFeeFixed);

        return {
            subtotal: Math.round(subtotal * 100) / 100,
            serviceFee,
            smallOrderFee,
            commission,
            deliveryFee,
            tax,
            discount,
            processingFee,
            totalAmount,
            merchantEarnings,
            currency,
            estimatedDeliveryMin,
            promoApplied,
            promoCodeId,
            // Said here as well as at checkout, so the basket screen can warn
            // about a load before the customer reaches the payment sheet and
            // the two can never disagree about what fits.
            capacity: isConciergeStore
                ? assessConciergeCapacity(
                    cart.items.map((item) => ({
                        name: item.product?.name ?? null,
                        quantity: item.quantity,
                    })),
                )
                : null,
        };
    }

    // ── Checkout ─────────────────────────────────────────────────────

    /**
     * Checkout - create an order from the user's cart.
     *
     * Flow:
     *  1. Validate cart, stock, MOV
     *  2. Generate quote (fees, promo)
     *  3. Decrement stock
     *  4. Create order + status history
     *  5. Process payment
     *  6. Clear cart
     *  7. Notify merchant
     *  8. Return order + payment info
     */
    async checkout(userId: string, input: CheckoutInput): Promise<CheckoutResult> {
        // 1. Load cart
        const cart = await this.cartService.getCartForCheckout(userId);
        if (!cart || !cart.items || cart.items.length === 0) {
            throw new Error("Cart is empty");
        }

        if (!cart.merchantId) {
            throw new Error("Cart has no merchant");
        }

        // 2. Get quote (validates MOV, calculates fees)
        const quote = await this.getQuote(userId, {
            deliveryType: input.deliveryType,
            deliveryLat: input.deliveryLat,
            deliveryLng: input.deliveryLng,
            deliveryAddress: input.deliveryAddress,
            promoCode: input.promoCode,
        });

        // 3. Validate delivery fields
        if (input.deliveryType === DeliveryType.DELIVERY) {
            if (!input.deliveryAddress || !input.deliveryLat || !input.deliveryLng) {
                throw new Error("Delivery address, latitude, and longitude are required for delivery orders");
            }
            // Deliveries must be prepaid: cash is only accepted for pickup orders.
            if (input.paymentMethod === OrderPaymentMethod.CASH) {
                throw new Error("Cash is not accepted for delivery orders. Please pay with card or mobile money.");
            }
        }

        // 4. Decrement stock (fail fast if out of stock) - per variant when set
        const stockItems = cart.items.map((item) => ({
            productId: item.productId,
            quantity: item.quantity,
            variantId: (item as any).variantId || null,
        }));

        const stockResult = await this.productService.decrementStock(stockItems);
        if (!stockResult.success) {
            // Load product names for the error message
            const outOfStockProducts = await AppDataSource.getRepository(Product).find({
                where: { id: In(stockResult.outOfStock || []) },
                select: ["id", "name", "stockQuantity"],
            });

            const names = outOfStockProducts.map(
                (p) => `"${p.name}" (available: ${p.stockQuantity})`
            );

            throw new Error(`Out of stock: ${names.join(", ")}`);
        }

        try {
            // 5. Build items snapshot (frozen at checkout time)
            const itemsSnapshot = cart.items.map((item) => ({
                productId: item.productId,
                productName: item.product?.name || "Unknown",
                productImage: item.product?.images?.[0] || null,
                quantity: item.quantity,
                unitPrice: Number(item.unitPrice),
                selectedOptions: item.selectedOptions,
                itemTotal: Number(item.itemTotal),
                variantId: (item as any).variantId || null,
                variantLabel: (item as any).variantLabel || null,
                instructions: (item as any).instructions || null,
            }));

            // 6. Generate order number
            const orderNumber = this.generateOrderNumber();

            // 7. Get currency. Products are priced in the MERCHANT's currency, so the
            // charge must use the merchant's country (an NGN cart must never be charged
            // as GHS just because the buyer's account country is unset or different).
            const user = await this.userRepo.findOne({ where: { id: userId } });
            const merchantUser = await this.userRepo.findOne({ where: { id: cart.merchantId } });
            const country = merchantUser?.country || user?.country || "GH";
            // Cash and mobile money only settle in the African markets Velo operates.
            if (!isAfricanCountry(country)
                && (input.paymentMethod === OrderPaymentMethod.CASH || input.paymentMethod === OrderPaymentMethod.MOMO)) {
                throw new Error("Only card payments are available in this market.");
            }
            const settings = await this.getSettings(country);
            const currency = settings?.currency || currencyForCountry(country);

            // 8. Generate pickup and delivery codes. The delivery PIN is MANDATORY
            // for deliveries: the driver must collect it from the customer to
            // complete the drop-off (it is no longer an opt-in at checkout).
            const isDelivery = input.deliveryType === DeliveryType.DELIVERY;
            let pickupCode: string | null = null;
            let deliveryCode: string | null = null;
            // Store-pickup orders get a customer pickup code (shown to the merchant at
            // the counter). Delivery orders do NOT: the merchant-side handshake uses the
            // driver's 4-digit PIN, so a customer pickup code here is dead data that has
            // confused testers into showing the wrong code.
            if (input.deliveryType === DeliveryType.PICKUP) {
                pickupCode = this.pickupCodeService.generate();
            }
            const requireDeliveryCode = isDelivery ? true : !!input.requireDeliveryCode;
            if (isDelivery) {
                deliveryCode = this.pickupCodeService.generate();
            }

            // 9. Create order. Online (momo/card) orders start as AWAITING_PAYMENT so
            // the merchant only sees them once the payment is confirmed; cash orders
            // go straight to PENDING.
            const isOnlinePayment = input.paymentMethod !== OrderPaymentMethod.CASH;

            // 8b. Concierge pickup stores.
            //
            // We buy these orders from the store with our own card before any
            // driver is involved, so the customer's money has to be taken up
            // front: cash on delivery would have us funding the basket. And
            // the order can only be promised inside the two hour window the
            // customer picked, not the usual ETA.
            const storeProfile = await conciergeService.getStoreProfile(cart.merchantId);
            const isConcierge = storeProfile?.fulfillmentType === FulfillmentType.CONCIERGE_PICKUP;

            let deliveryWindowStart: Date | null = null;
            let deliveryWindowEnd: Date | null = null;

            if (isConcierge) {
                if (!isOnlinePayment) {
                    throw new Error(
                        "This store needs card or mobile money. Cash on delivery is not available here.",
                    );
                }
                if (!input.deliveryWindowStart || !input.deliveryWindowEnd) {
                    throw new Error("Choose a delivery window for this store");
                }

                deliveryWindowStart = new Date(input.deliveryWindowStart);
                deliveryWindowEnd = new Date(input.deliveryWindowEnd);

                // Re-checked here rather than trusted from the browser: the
                // list of slots the customer was shown may be minutes old, and
                // a slot that has since passed, or that the store now closes
                // too soon to pack, must not be bookable. Throws with the
                // reason so the customer is told which of the three it is.
                await conciergeService.assertWindowBookable(
                    cart.merchantId,
                    deliveryWindowStart,
                    deliveryWindowEnd,
                );

                // Asked at checkout because our buyer is on a website with no
                // way to reach the customer when a shelf turns out to be
                // empty, and guessing is how somebody gets the wrong thing.
                if (
                    input.substitutionPreference &&
                    !Object.values(SubstitutionPreference).includes(input.substitutionPreference)
                ) {
                    throw new Error("Choose whether to substitute or refund an out of stock item");
                }
            }

            // A concierge order never goes to PENDING: that is the merchant's
            // queue, and there is no merchant here. It waits for our own desk
            // to buy it instead. See applyOrderPaidSideEffects.
            const initialStatus = isOnlinePayment ? OrderStatus.AWAITING_PAYMENT : OrderStatus.PENDING;
            // The processing fee is only charged on gateway payments; folding it into
            // totalAmount keeps the receipt equal to the amount charged.
            const processingFee = isOnlinePayment ? quote.processingFee : 0;
            const chargedTotal = Math.round((quote.totalAmount + processingFee) * 100) / 100;

            // Deliveries record the minimum vehicle tier the goods need, so dispatch only
            // offers the job to drivers whose vehicle can actually carry it.
            const requiredVehicleTier = isDelivery
                ? computeRequiredVehicleTier(cart.items.map((item) => ({
                    lengthIn: item.product?.lengthIn ?? null,
                    widthIn: item.product?.widthIn ?? null,
                    heightIn: item.product?.heightIn ?? null,
                    weightLb: item.product?.weightLb ?? null,
                    isFragile: item.product?.isFragile ?? false,
                    isPerishable: item.product?.isPerishable ?? false,
                    requiresOpenAir: item.product?.requiresOpenAir ?? false,
                    quantity: item.quantity,
                })))
                : null;

            // A scraped catalogue carries no dimensions, so the measurement
            // above answers CAR for everything from a coffee to a month of
            // groceries. Counting units and spotting the things that come in
            // sacks is the only signal there is.
            const capacity = isConcierge
                ? assessConciergeCapacity(
                    cart.items.map((item) => ({
                        name: item.product?.name ?? null,
                        quantity: item.quantity,
                    })),
                )
                : null;
            if (capacity?.tooLarge) {
                throw new Error(capacity.notice!);
            }
            const dispatchTier =
                capacity?.requiredTier && tierRank(capacity.requiredTier) > tierRank(requiredVehicleTier)
                    ? capacity.requiredTier
                    : requiredVehicleTier;

            const order = this.orderRepo.create({
                orderNumber,
                customerId: userId,
                merchantId: cart.merchantId,
                driverId: null,
                items: itemsSnapshot,
                currency,
                subtotal: quote.subtotal,
                serviceFee: quote.serviceFee,
                smallOrderFee: quote.smallOrderFee,
                commission: quote.commission,
                deliveryFee: quote.deliveryFee,
                discountAmount: quote.discount,
                processingFee,
                totalAmount: chargedTotal,
                merchantEarnings: quote.merchantEarnings,
                paymentMethod: input.paymentMethod,
                paymentStatus: OrderPaymentStatus.PENDING,
                paymentReference: null,
                deliveryType: input.deliveryType,
                deliveryAddress: input.deliveryAddress || null,
                deliveryLat: input.deliveryLat || null,
                deliveryLng: input.deliveryLng || null,
                requiredVehicleTier: dispatchTier,
                pickupCode,
                deliveryCode,
                requireDeliveryCode,
                pickupCodeVerifiedAt: null,
                deliveryCodeVerifiedAt: null,
                status: initialStatus,
                cancelledBy: null,
                cancellationReason: null,
                promoCodeId: quote.promoCodeId,
                customerNote: input.customerNote || null,
                merchantNote: null,
                // Copied onto the order rather than read back off the store,
                // because a store can be re-tagged and an order's pickup
                // facts must not change under it.
                deliveryWindowStart,
                deliveryWindowEnd,
                storeZipCode: isConcierge ? (storeProfile?.storeZipCode ?? null) : null,
                storeAddress: isConcierge
                    ? (storeProfile?.storePickupAddress ?? storeProfile?.address ?? null)
                    : null,
                // Default to substituting, which is what most people want and
                // what the checkout preselects, but only where the question
                // applies at all.
                substitutionPreference: isConcierge
                    ? (input.substitutionPreference ?? SubstitutionPreference.SUBSTITUTE)
                    : null,
                substitutionNote: isConcierge ? (input.substitutionNote?.trim() || null) : null,
                // A large first order spends our own money at a till before
                // anybody has met this customer. Held rather than refused:
                // most of them are real, and the desk clears it in a minute.
                conciergeVerificationRequired: isConcierge && (await this.needsFirstOrderCheck(
                    userId,
                    chargedTotal,
                    settings,
                )),
            });

            const savedOrder = await this.orderRepo.save(order);

            // 10. Record initial status
            await this.recordStatusChange(
                savedOrder.id,
                null,
                initialStatus,
                userId,
                "customer",
                isOnlinePayment ? "Order placed, awaiting payment" : "Order placed"
            );

            // 10b. Emit WebSocket event for real-time tracking
            emitOrderEvent(savedOrder.id, "order:status", {
                orderId: savedOrder.id,
                status: initialStatus,
                updatedAt: new Date().toISOString(),
            });

            // 11. Increment promo usage
            if (quote.promoCodeId) {
                await this.promoRepo.increment(
                    { id: quote.promoCodeId },
                    "usedCount",
                    1
                );
            }

            // 12. Process payment (if not cash)
            let paymentResult = null;
            if (input.paymentMethod !== OrderPaymentMethod.CASH) {
                try {
                    const pmtResult = await this.paymentService.processOrderPayment({
                        orderId: savedOrder.id,
                        userId,
                        amount: chargedTotal,
                        subtotal: quote.subtotal,
                        serviceFee: quote.serviceFee,
                        smallOrderFee: quote.smallOrderFee,
                        deliveryFee: quote.deliveryFee,
                        method: input.paymentMethod as any,
                        country,
                        phoneNumber: input.phoneNumber || user?.phoneNumber || undefined,
                        email: user?.email || undefined,
                        hostedCheckout: input.hostedCheckout,
                    });

                    // ── Gate: if payment initiation failed, roll back ──
                    if (!pmtResult.success) {
                        log.error("Payment initiation failed during checkout, rolling back order", {
                            orderId: savedOrder.id,
                            paymentId: pmtResult.paymentId,
                            paymentStatus: pmtResult.status,
                            message: pmtResult.message,
                        });
                        await this.productService.restoreStock(stockItems);
                        await this.historyRepo.delete({ orderId: savedOrder.id });
                        await this.orderRepo.delete(savedOrder.id);
                        throw new Error(
                            `Payment failed: ${pmtResult.message || "Could not initiate payment. Please try again."}`
                        );
                    }

                    paymentResult = {
                        reference: pmtResult.reference,
                        authorizationUrl: pmtResult.authorizationUrl,
                        clientSecret: pmtResult.clientSecret,
                        status: pmtResult.status,
                    };

                    // Update payment reference on order
                    savedOrder.paymentReference = pmtResult.reference;
                    if (pmtResult.status === PaymentRecordStatus.SUCCESS) {
                        savedOrder.paymentStatus = OrderPaymentStatus.PAID;
                    }
                    await this.orderRepo.save(savedOrder);
                } catch (payError) {
                    // Payment failed - restore stock, delete order (if not already rolled back above)
                    if (!(payError as Error).message.startsWith("Payment failed")) {
                        log.error("Payment threw during checkout, restoring stock", {
                            orderId: savedOrder.id,
                            error: (payError as Error).message,
                        });
                        await this.productService.restoreStock(stockItems);
                        await this.historyRepo.delete({ orderId: savedOrder.id });
                        await this.orderRepo.delete(savedOrder.id);
                    }
                    throw payError instanceof Error ? payError : new Error(`Payment failed: ${payError}`);
                }
            }

            // 13. Clear cart
            await this.cartService.clearCart(userId);
            cartEventsTotal.inc({ action: "checkout" });

            // 14. Notify merchant and customer that the order was placed. Online
            // (momo/card) orders are still AWAITING_PAYMENT here, so we defer ALL of
            // this to applyOrderPaidSideEffects (fired when the payment confirms) to
            // keep unpaid orders off the merchant's queue. Cash orders notify now.
            if (!isOnlinePayment) {
                await this.notifyOrderPlaced(savedOrder, cart.merchantId, orderNumber, quote.totalAmount, currency, cart.items.length, input.deliveryType);
                // Cash orders get their pickup/delivery codes at checkout; online
                // orders only after payment (issuing them here let buyers collect
                // goods without ever completing the payment).
                if (pickupCode) {
                    await this.sendOrderCodesNotification(savedOrder);
                }
            }

            // 16. Metrics
            orderEventsTotal.inc({
                status: OrderStatus.PENDING,
                type: input.deliveryType,
            });

            log.info("Order created", {
                orderId: savedOrder.id,
                orderNumber,
                customerId: userId,
                merchantId: cart.merchantId,
                totalAmount: quote.totalAmount,
                paymentMethod: input.paymentMethod,
                deliveryType: input.deliveryType,
            });

            return {
                order: savedOrder,
                payment: paymentResult,
            };
        } catch (error) {
            // If order creation fails after stock decrement, restore stock
            if (!(error as Error).message.startsWith("Payment failed")) {
                await this.productService.restoreStock(stockItems);
            }
            throw error;
        }
    }

    // ── Customer Order Queries ───────────────────────────────────────

    /**
     * Get customer's active/ongoing order (not completed or cancelled).
     */
    async getActiveOrder(customerId: string): Promise<Order | null> {
        const activeStatuses = [
            OrderStatus.PENDING,
            OrderStatus.ACCEPTED,
            OrderStatus.PREPARING,
            OrderStatus.READY_FOR_PICKUP,
            OrderStatus.READY_FOR_DELIVERY,
            OrderStatus.DRIVER_ASSIGNED,
            OrderStatus.PICKED_UP,
            OrderStatus.IN_TRANSIT,
        ];

        return this.orderRepo.findOne({
            where: activeStatuses.map((status) => ({ customerId, status })),
            relations: {
                merchant: { merchantProfile: true },
                driver: { driverProfile: true },
                statusHistory: true,
            },
            order: { createdAt: "DESC" },
        });
    }

    /**
     * Get customer's orders with pagination.
     */
    /**
     * Blank the pickup/delivery codes on an unpaid ONLINE order so no client can
     * show or use them before the money is collected (cash orders keep theirs).
     */
    private maskUnpaidCodes<T extends Order>(order: T): T {
        if (order
            && order.paymentMethod !== OrderPaymentMethod.CASH
            && order.paymentStatus !== OrderPaymentStatus.PAID
            && order.paymentStatus !== OrderPaymentStatus.ESCROWED) {
            (order as any).pickupCode = null;
            (order as any).deliveryCode = null;
        }
        return order;
    }

    async getCustomerOrders(
        customerId: string,
        params: {
            status?: OrderStatus;
            page?: number;
            limit?: number;
        }
    ): Promise<{ orders: Order[]; total: number; page: number; limit: number }> {
        const page = params.page || 1;
        const limit = Math.min(params.limit || 20, 50);
        const offset = (page - 1) * limit;

        const where: FindOptionsWhere<Order> = { customerId };
        if (params.status) where.status = params.status;

        const [orders, total] = await this.orderRepo.findAndCount({
            where,
            // Load the merchant profile so order history can show the store's business
            // name (the merchant relation is a bare User; the name is on merchantProfile).
            // Item names are already embedded in the items JSONB snapshot.
            relations: { merchant: { merchantProfile: true } },
            order: { createdAt: "DESC" },
            skip: offset,
            take: limit,
        });

        return { orders: orders.map((o) => this.maskUnpaidCodes(o)), total, page, limit };
    }

    /**
     * Get a single order with full details (items, status history, merchant info).
     */
    async getOrderById(orderId: string, userId: string): Promise<Order | null> {
        const order = await this.orderRepo.findOne({
            where: { id: orderId },
            relations: {
                customer: true,
                merchant: { merchantProfile: true },
                driver: true,
                statusHistory: true,
            },
        });

        if (!order) return null;

        // Only allow the customer, merchant, driver, or admin to view
        if (
            order.customerId !== userId &&
            order.merchantId !== userId &&
            order.driverId !== userId
        ) {
            throw new Error("You do not have access to this order");
        }

        return this.maskUnpaidCodes(order);
    }

    // ── Customer Cancel ─────────────────────────────────────────────

    /**
     * Customer cancels their own order.
     * Only allowed in PENDING or ACCEPTED status.
     */
    async cancelOrder(
        orderId: string,
        customerId: string,
        reason?: string
    ): Promise<Order> {
        const order = await this.orderRepo.findOne({
            where: { id: orderId, customerId },
        });

        if (!order) throw new Error("Order not found");

        // A customer may cancel any time *before the goods leave the merchant* -
        // i.e. before the order is picked up / in transit / delivered. This covers
        // in-progress orders (preparing, ready, driver-assigned), not just brand-new ones.
        const cancellableStatuses = [
            OrderStatus.AWAITING_PAYMENT,
            OrderStatus.PENDING,
            OrderStatus.ACCEPTED,
            OrderStatus.PREPARING,
            OrderStatus.READY_FOR_PICKUP,
            OrderStatus.READY_FOR_DELIVERY,
            OrderStatus.DRIVER_ASSIGNED,
        ];
        if (!cancellableStatuses.includes(order.status)) {
            throw new Error(
                `Cannot cancel order in "${order.status}" status. Orders can only be cancelled before they are picked up.`
            );
        }

        const fromStatus = order.status;
        const assignedDriverId = order.driverId;
        const resolvedReason = reason || "Cancelled by customer";

        // If payment was already captured, cancelling creates a refund obligation.
        const refundDue =
            order.paymentStatus === OrderPaymentStatus.PAID ||
            order.paymentStatus === OrderPaymentStatus.ESCROWED;

        order.status = OrderStatus.CANCELLED;
        order.cancelledBy = OrderCancelledBy.CUSTOMER;
        order.cancellationReason = resolvedReason;
        order.cancelledAt = new Date();
        order.driverId = null; // release any assigned driver back to the pool

        await this.orderRepo.save(order);
        await this.recordStatusChange(
            orderId,
            fromStatus,
            OrderStatus.CANCELLED,
            customerId,
            "customer",
            resolvedReason
        );

        // Emit WebSocket event for real-time tracking
        emitOrderEvent(orderId, "order:status", {
            orderId,
            status: OrderStatus.CANCELLED,
            updatedAt: new Date().toISOString(),
        });

        // Restore stock
        const stockItems = (order.items || []).map((item) => ({
            productId: item.productId,
            quantity: item.quantity,
            variantId: (item as any).variantId || null,
        }));
        if (stockItems.length > 0) {
            await this.productService.restoreStock(stockItems);
        }

        // Notify merchant
        await this.notificationService.notify(
            order.merchantId,
            NotificationType.ORDER_CANCELLED,
            "Order Cancelled ❌",
            `Order #${order.orderNumber} was cancelled by the customer${reason ? `: ${reason}` : ""}.`,
            { orderId, status: OrderStatus.CANCELLED }
        );

        // Release & notify the assigned driver, if any, so they stop heading to pickup.
        if (assignedDriverId) {
            await this.notificationService.notify(
                assignedDriverId,
                NotificationType.ORDER_CANCELLED,
                "Delivery Cancelled ❌",
                `Order #${order.orderNumber} was cancelled by the customer. You can pick up another delivery.`,
                { orderId, status: OrderStatus.CANCELLED }
            );
        }

        // Refund the full amount back to the customer's original momo/card via
        // Paystack (wallet is only the fallback when there is no gateway payment).
        if (refundDue) {
            order.paymentStatus = OrderPaymentStatus.REFUNDED;
            await this.orderRepo.save(order);
            const result = await this.paymentService.refundToSource({
                orderId,
                userId: customerId,
                walletAmount: Number(order.totalAmount),
                reason: `Refund: order #${order.orderNumber} cancelled`,
            }).catch((e) => { log.warn("Order refund failed", { orderId, error: (e as Error).message }); return { toSource: false }; });
            await this.notificationService.notify(
                customerId,
                NotificationType.ORDER_CANCELLED,
                "Refund on the way 💸",
                `Your order #${order.orderNumber} was cancelled. ${(result as any).toSource ? "Your payment is being refunded to your original payment method." : "Your refund has been credited to your Velo wallet."}`,
                { orderId, status: OrderStatus.CANCELLED, refundDue: true }
            );
        }

        orderEventsTotal.inc({ status: "cancelled", type: order.deliveryType });
        log.info("Order cancelled by customer", {
            orderId,
            customerId,
            reason: resolvedReason,
            fromStatus,
            driverReleased: Boolean(assignedDriverId),
            refundDue,
        });

        return order;
    }

    /**
     * Auto-cancel orders the merchant never accepted within the SLA window.
     * Refunds paid customers to their wallet, restores stock, logs a merchant
     * penalty, and notifies both sides. Returns the count cancelled.
     */
    async autoCancelStaleOrders(maxAgeMinutes = 10): Promise<number> {
        const cutoff = new Date(Date.now() - maxAgeMinutes * 60 * 1000);
        const stale = await this.orderRepo.find({
            where: { status: OrderStatus.PENDING, createdAt: LessThan(cutoff) },
            take: 50,
        });

        let cancelled = 0;
        for (const order of stale) {
            try {
                const refundDue = order.paymentStatus === OrderPaymentStatus.PAID
                    || order.paymentStatus === OrderPaymentStatus.ESCROWED;

                order.status = OrderStatus.CANCELLED;
                order.cancelledBy = OrderCancelledBy.SYSTEM;
                order.cancellationReason = "Merchant did not respond in time";
                order.cancelledAt = new Date();
                if (refundDue) order.paymentStatus = OrderPaymentStatus.REFUNDED;
                await this.orderRepo.save(order);
                await this.recordStatusChange(order.id, OrderStatus.PENDING, OrderStatus.CANCELLED, "system", "system", "Auto-cancelled (merchant timeout)");
                emitOrderEvent(order.id, "order:status", { orderId: order.id, status: OrderStatus.CANCELLED, updatedAt: new Date().toISOString() });

                // Restore stock
                const stockItems = (order.items || []).map((i) => ({ productId: i.productId, quantity: i.quantity, variantId: (i as any).variantId || null }));
                if (stockItems.length > 0) await this.productService.restoreStock(stockItems);

                // Refund to the original payment method (wallet fallback).
                let refundedToSource = false;
                if (refundDue) {
                    const r = await this.paymentService.refundToSource({
                        orderId: order.id,
                        userId: order.customerId,
                        walletAmount: Number(order.totalAmount),
                        reason: `Refund: order #${order.orderNumber} auto-cancelled`,
                    }).catch((e) => { log.warn("Auto-cancel refund failed", { orderId: order.id, error: e.message }); return { toSource: false }; });
                    refundedToSource = (r as any).toSource;
                }

                // Merchant penalty counter
                await this.statsRepo.increment({ merchantId: order.merchantId }, "autoCancelledOrders", 1)
                    .catch(() => {});

                await this.notificationService.notify(order.customerId, NotificationType.ORDER_CANCELLED, "Order cancelled",
                    `Order #${order.orderNumber} was auto-cancelled because the merchant did not respond.${refundDue ? (refundedToSource ? " You have been refunded to your original payment method." : " You have been refunded to your Velo wallet.") : ""}`,
                    { orderId: order.id });
                await this.notificationService.notify(order.merchantId, NotificationType.ORDER_CANCELLED, "Order missed",
                    `Order #${order.orderNumber} was auto-cancelled after no response. This affects your performance.`,
                    { orderId: order.id });

                cancelled++;
            } catch (err) {
                log.warn("Auto-cancel failed for an order", { orderId: order.id, error: (err as Error).message });
            }
        }
        return cancelled;
    }

    /**
     * Reap online orders that were never paid (still AWAITING_PAYMENT after the
     * window). No refund (no money came in) and no merchant penalty (the merchant
     * never saw the order); we just restore stock and cancel so inventory is not
     * held hostage by abandoned checkouts. Returns the count reaped.
     */
    async reapUnpaidOrders(maxAgeMinutes = 10): Promise<number> {
        const cutoff = new Date(Date.now() - maxAgeMinutes * 60 * 1000);
        const stale = await this.orderRepo.find({
            where: { status: OrderStatus.AWAITING_PAYMENT, createdAt: LessThan(cutoff) },
            take: 50,
        });

        let reaped = 0;
        for (const order of stale) {
            try {
                order.status = OrderStatus.CANCELLED;
                order.cancelledBy = OrderCancelledBy.SYSTEM;
                order.cancellationReason = "Payment not completed in time";
                order.cancelledAt = new Date();
                await this.orderRepo.save(order);
                await this.recordStatusChange(order.id, OrderStatus.AWAITING_PAYMENT, OrderStatus.CANCELLED, "system", "system", "Auto-cancelled (payment not completed)");
                emitOrderEvent(order.id, "order:status", { orderId: order.id, status: OrderStatus.CANCELLED, updatedAt: new Date().toISOString() });

                const stockItems = (order.items || []).map((i) => ({ productId: i.productId, quantity: i.quantity, variantId: (i as any).variantId || null }));
                if (stockItems.length > 0) await this.productService.restoreStock(stockItems);

                await this.notificationService.notify(order.customerId, NotificationType.ORDER_CANCELLED, "Order cancelled",
                    `Order #${order.orderNumber} was cancelled because the payment was not completed.`,
                    { orderId: order.id });

                reaped++;
            } catch (err) {
                log.warn("Unpaid-order reap failed", { orderId: order.id, error: (err as Error).message });
            }
        }
        return reaped;
    }

    /**
     * Send the customer their pickup (and optional delivery) code for an order.
     * Called at checkout for CASH orders, and from the payment side effects once
     * an online payment is CONFIRMED (never before the money is collected).
     */
    async sendOrderCodesNotification(order: Order): Promise<void> {
        const isDelivery = order.deliveryType === DeliveryType.DELIVERY;
        // Delivery: the customer only ever holds the DELIVERY code, which they hand to
        // their driver at drop-off. They have no contact with the merchant, and the
        // merchant-side handshake uses the driver's own PIN, so no pickup code is shown.
        // Store pickup: the customer shows their pickup code to the merchant at the counter.
        if (isDelivery) {
            if (!order.deliveryCode) return;
            await this.notificationService.notify(
                order.customerId,
                NotificationType.PICKUP_CODE_GENERATED,
                "Your Delivery Code 🔐",
                `Order #${order.orderNumber}: your delivery code is ${order.deliveryCode}. Give it to your driver when they arrive with your order.`,
                {
                    orderId: order.id,
                    orderNumber: order.orderNumber,
                    deliveryCode: order.deliveryCode,
                }
            );
            return;
        }

        if (!order.pickupCode) return;
        await this.notificationService.notify(
            order.customerId,
            NotificationType.PICKUP_CODE_GENERATED,
            "Your Pickup Code 📦",
            `Order #${order.orderNumber}: your pickup code is ${order.pickupCode}. Show it to the merchant to collect your order.`,
            {
                orderId: order.id,
                orderNumber: order.orderNumber,
                pickupCode: order.pickupCode,
            }
        );
    }

    /**
     * Notify the merchant (in-app + SMS) and the customer that an order was
     * placed and is awaiting merchant confirmation. Used at checkout for cash
     * orders and from the payment side effects once an online order is paid.
     */
    private async notifyOrderPlaced(
        order: Order,
        merchantId: string,
        orderNumber: string,
        totalAmount: number,
        currency: string,
        itemCount: number,
        deliveryType: DeliveryType
    ): Promise<void> {
        // Merchant in-app: the seller decides accept/prepare/ready; nothing auto-advances.
        await this.notificationService.notify(
            merchantId,
            NotificationType.ORDER_PLACED,
            "New Order! 🛒",
            `Order #${orderNumber} - ${formatCurrency(totalAmount, currency)} (${itemCount} item${itemCount > 1 ? "s" : ""})`,
            { orderId: order.id, orderNumber, totalAmount, deliveryType }
        );

        // Merchant SMS so they see new orders with the app closed. Best-effort.
        try {
            const merchantUser = await this.userRepo.findOne({ where: { id: merchantId } });
            if (merchantUser?.phoneNumber) {
                await this.notificationService.notifyBySms(
                    merchantUser.phoneNumber,
                    `New VeloHUB order #${orderNumber} (${formatCurrency(totalAmount, currency)}). Open the app to accept and prepare it.`
                );
            }
        } catch (smsErr) {
            log.warn("Merchant new-order SMS failed (non-fatal)", { error: (smsErr as Error).message });
        }

        // Customer confirmation.
        await this.notificationService.notify(
            order.customerId,
            NotificationType.ORDER_PLACED,
            "Order Placed! 🛍️",
            `Your order #${orderNumber} has been placed and is awaiting confirmation from the merchant.`,
            { orderId: order.id, orderNumber, totalAmount, deliveryType }
        );
    }

    /**
     * Move an online order from AWAITING_PAYMENT to PENDING once its payment is
     * confirmed, then notify both parties and issue the pickup/delivery codes.
     * Called from the payment side effects. Idempotent: a non-awaiting order is
     * left untouched so a webhook + callback double-fire never double-notifies.
     */
    async applyOrderPaidSideEffects(orderId: string): Promise<void> {
        const order = await this.orderRepo.findOne({ where: { id: orderId } });
        if (!order || order.status !== OrderStatus.AWAITING_PAYMENT) return;

        // A concierge order has no merchant watching a tablet: it lands on
        // our own desk, where someone buys it from the store. Sending it to
        // PENDING would put it in a merchant queue nobody reads, and would
        // broadcast it to drivers hours before anything is packed.
        const isConcierge = !!order.storeZipCode || !!order.deliveryWindowStart;
        const nextStatus = isConcierge ? OrderStatus.PENDING_CONCIERGE : OrderStatus.PENDING;

        order.status = nextStatus;
        await this.orderRepo.save(order);

        await this.recordStatusChange(order.id, OrderStatus.AWAITING_PAYMENT, nextStatus, order.customerId, "system", "Payment confirmed");
        emitOrderEvent(order.id, "order:status", {
            orderId: order.id,
            status: nextStatus,
            updatedAt: new Date().toISOString(),
        });

        // The merchant notification is skipped for concierge, because there
        // is no merchant to tell. The customer still gets their codes.
        if (!isConcierge) {
            await this.notifyOrderPlaced(order, order.merchantId, order.orderNumber, Number(order.totalAmount), order.currency, order.items?.length || 1, order.deliveryType);
        } else {
            // Milestone one of three. A concierge customer hears nothing at all
            // between paying and a driver appearing, which is an hour or more
            // of silence after we have taken their money, so the window they
            // chose is read back to them the moment the payment lands.
            await this.notifyConciergeConfirmed(order);
        }
        await this.sendOrderCodesNotification(order);
    }

    /**
     * Is this a first concierge order big enough to check first?
     *
     * "First" counts any order this customer has had delivered before, not
     * just a concierge one: somebody we have already served is not a stranger
     * whatever they bought last time.
     */
    private async needsFirstOrderCheck(
        customerId: string,
        total: number,
        settings: PlatformSettings | null,
    ): Promise<boolean> {
        const threshold = Number(settings?.conciergeVerifyFirstOrderOver ?? 120);
        if (!(threshold > 0) || total < threshold) return false;

        const served = await this.orderRepo.count({
            where: {
                customerId,
                status: In([OrderStatus.DELIVERED, OrderStatus.COMPLETED]),
            },
        });
        return served === 0;
    }

    /**
     * "We have your order and here is when it arrives."
     *
     * Separate from notifyOrderPlaced because that one tells a merchant their
     * tablet has something on it, and there is no merchant here. This one is
     * for the customer, and the only thing they want to know is the window.
     */
    private async notifyConciergeConfirmed(order: Order): Promise<void> {
        const window = formatWindowRange(order.deliveryWindowStart, order.deliveryWindowEnd);
        await this.notificationService.notify(
            order.customerId,
            NotificationType.ORDER_PLACED,
            "Order confirmed",
            window
                ? `We are buying order #${order.orderNumber} now. It arrives between ${window}.`
                : `We are buying order #${order.orderNumber} now and will be in touch shortly.`,
            {
                orderId: order.id,
                orderNumber: order.orderNumber,
                status: order.status,
                deliveryWindowStart: order.deliveryWindowStart,
                deliveryWindowEnd: order.deliveryWindowEnd,
            },
        );

        // And the same thing in writing, because a concierge order placed on
        // the website belongs to somebody with no app: the delivery PIN the
        // driver asks for at the door would otherwise be pushed to a phone
        // with nothing installed on it, and the drop-off could not be
        // completed. Best effort: a mail server that is down must not undo a
        // payment that has already landed.
        try {
            const customer = await this.userRepo.findOne({ where: { id: order.customerId } });
            if (customer?.email) {
                const store = await this.merchantRepo.findOne({
                    where: { userId: order.merchantId },
                });
                const base = (process.env.SHOP_BASE_URL || "https://shopvelodash.com").replace(/\/+$/, "");
                const { EmailService } = await import("./email-service");
                await EmailService.sendSameDayConfirmation({
                    to: customer.email,
                    orderNumber: order.orderNumber,
                    storeName: store?.businessName ?? null,
                    window,
                    total: Number(order.totalAmount).toFixed(2),
                    currency: order.currency,
                    deliveryCode: order.deliveryCode,
                    trackUrl: `${base}/same-day/order/${order.id}`,
                });
            }
        } catch (e) {
            log.warn("Concierge confirmation email failed (non-fatal)", {
                orderId: order.id, error: (e as Error).message,
            });
        }
    }

    // ── Helpers ──────────────────────────────────────────────────────

    /**
     * Generate a human-readable order number: "ORD-XXXXXX"
     * Uses 6 uppercase alphanumeric characters.
     */
    private generateOrderNumber(): string {
        const chars = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
        let code = "";
        for (let i = 0; i < 6; i++) {
            code += chars.charAt(Math.floor(Math.random() * chars.length));
        }
        return `ORD-${code}`;
    }

    /**
     * Apply a promo code and return the discount amount.
     * Returns null if code is invalid/expired/not applicable.
     */
    private async applyPromoCode(
        code: string,
        subtotal: number,
        merchantId: string,
        deliveryFee: number = 0,
        category: string | null = null
    ): Promise<{ discount: number; promoCodeId: string; isDeliveryWaiver: boolean } | null> {
        const promo = await this.promoRepo.findOne({
            where: { code: code.toUpperCase(), isActive: true },
        });

        if (!promo) return null;

        // Check expiry
        if (promo.expiryDate && new Date(promo.expiryDate) < new Date()) {
            return null;
        }

        // Check usage limit
        if (promo.usageLimit && promo.usedCount >= promo.usageLimit) {
            return null;
        }

        // Check applicability (must be for orders or both)
        if (promo.applicableTo === PromoApplicableTo.RIDES) {
            return null;
        }

        // Check merchant restriction
        if (promo.merchantId && promo.merchantId !== merchantId) {
            return null;
        }

        // Check category restriction (e.g. "Pharmacy" only, "Restaurant" only).
        // Compared case-insensitively against the merchant's category.
        if (promo.categoryRestriction &&
            promo.categoryRestriction.trim().toLowerCase() !== (category ?? "").trim().toLowerCase()) {
            return null;
        }

        // Check minimum order value
        if (promo.minOrderValue && subtotal < Number(promo.minOrderValue)) {
            return null;
        }

        // Calculate discount
        let discount = 0;
        if (promo.discountType === "free_delivery") {
            // Waive the delivery fee: the discount equals the fee so the total nets it
            // to zero. On pickup orders (deliveryFee 0) this is a no-op discount.
            discount = deliveryFee;
        } else if (promo.discountType === "fixed") {
            discount = Number(promo.discountValue);
        } else {
            // Default to percentage
            discount = Math.round(subtotal * (Number(promo.discountValue || promo.discountPercent) / 100) * 100) / 100;
        }

        // Apply max discount cap
        if (promo.maxDiscountAmt) {
            discount = Math.min(discount, Number(promo.maxDiscountAmt));
        }

        // A free-delivery waiver offsets the delivery fee, not the items, so it is
        // bounded by the delivery fee (already set above) and must NOT be capped at
        // the subtotal. Item discounts (percentage/fixed) can never exceed the items.
        const isDeliveryWaiver = promo.discountType === "free_delivery";
        if (!isDeliveryWaiver) {
            discount = Math.min(discount, subtotal);
        }

        return { discount, promoCodeId: promo.id, isDeliveryWaiver };
    }

    /**
     * Get platform settings for a country.
     */
    private async getSettings(country: string): Promise<PlatformSettings | null> {
        return this.settingsRepo.findOne({
            where: { country, isActive: true },
        });
    }

    /**
     * Get the effective rate - merchant override > platform default > fallback.
     */
    private getRate(
        merchantOverride: number | null | undefined,
        platformDefault: number | undefined,
        fallback: number
    ): number {
        if (merchantOverride !== null && merchantOverride !== undefined) {
            return Number(merchantOverride);
        }
        if (platformDefault !== undefined) {
            return Number(platformDefault);
        }
        return fallback;
    }

    /**
     * Record an order status change in the history table.
     */
    private async recordStatusChange(
        orderId: string,
        fromStatus: OrderStatus | null,
        toStatus: OrderStatus,
        changedBy: string,
        role: string,
        note?: string
    ): Promise<void> {
        const entry = this.historyRepo.create({
            orderId,
            fromStatus,
            toStatus,
            changedBy,
            changedByRole: role,
            note: note || null,
        });
        await this.historyRepo.save(entry);
    }

    /**
     * Acquire a distributed lock for an order (prevents double-accept, etc.).
     */
    async acquireLock(orderId: string): Promise<boolean> {
        const result = await redis.set(
            ORDER_LOCK_KEY(orderId),
            "locked",
            "EX",
            ORDER_LOCK_TTL,
            "NX"
        );
        return result === "OK";
    }

    /**
     * Release the distributed lock for an order.
     */
    async releaseLock(orderId: string): Promise<void> {
        await redis.del(ORDER_LOCK_KEY(orderId));
    }
}
