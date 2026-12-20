import { Not, In } from "typeorm";
import { AppDataSource } from "../db/data-source";
import { Order, OrderStatus, DeliveryType, OrderCancelledBy, OrderPaymentMethod, PickupHandoffType } from "../models/order";
import { zipsAreNear, normaliseZip, LaunchArea } from "../config/concierge-chains";
import { formatWindowRange, conciergeService } from "./concierge-service";
import { OrderStatusHistory } from "../models/order-status-history";
import { MerchantProfile } from "../models/merchant-profile";
import { User } from "../models/user";
import { RedisLocationService } from "./redis-location-service";
import { SettlementService, SettlementResult } from "./settlement-service";
import { WalletService } from "./wallet-service";
import { ReferralService } from "./referral-service";
import { DriverProfile } from "../models/driver-profile";
import { vehicleMeetsTier } from "../utils/vehicle-tier";
import { NotificationService } from "./notification-service";
import { NotificationType } from "../models/notification";
import { redis } from "../utils/redis";
import { createServiceLogger } from "../utils/logger";
import { orderEventsTotal } from "../utils/metrics";
import { emitOrderEvent } from "../socket-gateway";

const log = createServiceLogger("DeliveryService");

// Redis keys
const DELIVERY_LOCK_KEY = (orderId: string) => `delivery:lock:${orderId}`;
const DELIVERY_LOCK_TTL = 15; // seconds - prevent double-accept
const DELIVERY_CODE_ATTEMPTS_KEY = (orderId: string) => `delivery:code:attempts:${orderId}`;
const MAX_CODE_ATTEMPTS = 5;
const CODE_ATTEMPTS_TTL = 3600;

/**
 * How long drivers in the store's own zip get a concierge pickup to
 * themselves before it opens to everyone in radius. Five minutes, per the
 * brief: long enough to matter, short enough that a quiet zip does not
 * strand the order.
 */
const LOCAL_FIRST_REFUSAL_MS = 5 * 60_000;

/**
 * May this driver see this concierge job yet?
 *
 * Pure and exported because it is the whole of Epic 3's dispatch rule, and
 * burying it inside a query builder is how it would go untested.
 *
 * Matched on zip and never on distance: a concierge store is created from a
 * chain and a zip and has no coordinates, so a radius check would hide every
 * one of these jobs from every driver.
 */
export function conciergeJobVisibleTo(
    driverZip: string | null | undefined,
    storeZip: string | null | undefined,
    releasedAt: Date,
    now: Date = new Date(),
    /** Set once the team has widened the search on a job nobody took. */
    boosted = false,
    /** The patches the desk set; the five in config when not given. */
    areas?: ReadonlyArray<LaunchArea>,
): boolean {
    const driver = normaliseZip(driverZip);
    const store = normaliseZip(storeZip);
    if (!driver || !store) return false;

    // The store's own zip always sees it, from the moment it is released.
    if (driver === store) return true;

    if (!zipsAreNear(driver, store, areas)) return false;

    // A boosted job has already waited too long. The head start exists to
    // give the nearest driver first refusal, and by now they have refused.
    if (boosted) return true;

    // The wider patch waits out the local head start, so nobody crosses a
    // city for a bay a nearer driver was about to take. After that it opens,
    // because an unclaimed job helps no one.
    const waited = now.getTime() - releasedAt.getTime();
    return waited >= LOCAL_FIRST_REFUSAL_MS;
}

// ── Result Types ────────────────────────────────────────────────────

export interface AvailableDelivery {
    orderId: string;
    orderNumber: string;
    merchantName: string;
    merchantLat: number | null;
    merchantLng: number | null;
    deliveryAddress: string | null;
    deliveryLat: number | null;
    deliveryLng: number | null;
    estimatedDistanceKm: number | null;
    deliveryFee: number;
    /** Extra pay added to shift a job nobody took. Zero on a normal job. */
    dispatchBoost: number;
    itemCount: number;
    currency: string;
    createdAt: Date;
    /** Minimum vehicle tier this order needs (drives the job-card badge). */
    requiredVehicleTier: string | null;

    // ── Concierge pickup ──
    // Set only on orders from a store we buy from rather than one that sells
    // through us. The driver quotes the code at the counter and collects a
    // bag that is already paid for, so the card has to carry these.
    isConciergePickup: boolean;
    storeZipCode: string | null;
    storeAddress: string | null;
    conciergeConfirmationCode: string | null;
    conciergePickupName: string | null;
    conciergePickupInstructions: string | null;
    /** Where the driver collects: a bay, a shelf or a drive-thru lane. */
    conciergeHandoffType: PickupHandoffType | null;
    /** The two hour slot the customer chose, if this is a concierge order. */
    deliveryWindowStart: Date | null;
    deliveryWindowEnd: Date | null;
}

// ── Service ─────────────────────────────────────────────────────────

/**
 * DeliveryService - Driver-facing delivery operations.
 *
 * - List available deliveries nearby
 * - Accept a delivery
 * - Update delivery status (picked_up → in_transit → delivered)
 * - Complete delivery → trigger settlement
 */
export class DeliveryService {
    private orderRepo = AppDataSource.getRepository(Order);
    private historyRepo = AppDataSource.getRepository(OrderStatusHistory);
    private merchantProfileRepo = AppDataSource.getRepository(MerchantProfile);
    private userRepo = AppDataSource.getRepository(User);
    private driverProfileRepo = AppDataSource.getRepository(DriverProfile);
    private redisLocation = new RedisLocationService();

    private settlementService = new SettlementService();
    private walletService = new WalletService();
    private notificationService = new NotificationService();
    private referralService = new ReferralService();

    // ── Available Deliveries ────────────────────────────────────────

    /**
     * Get available deliveries - orders that are READY_FOR_DELIVERY + delivery type.
     * Optionally filters by driver's lat/lng proximity (simple distance filter).
     */
    async getAvailableDeliveries(
        driverId: string,
        params?: { lat?: number; lng?: number; radiusKm?: number }
    ): Promise<AvailableDelivery[]> {
        // The driver's own country: a delivery must be in the same market (a
        // Nigeria order must never surface to a Ghana driver, even if geo is stale).
        const driver = await this.userRepo.findOne({ where: { id: driverId } });
        const driverCountry = driver?.country || null;

        // The driver's vehicle decides which loads they can carry: an order whose goods
        // need an SUV must never surface to a bike rider.
        const driverProfile = await this.driverProfileRepo.findOne({ where: { userId: driverId } });
        const driverVehicle = driverProfile?.vehicleType || null;
        const driverZip = driverProfile?.zipCode?.trim() || null;

        // Resolve the driver's live location. The app may not send it, so fall back
        // to the Redis geo the driver streams while online. Without a location we
        // cannot enforce the radius, so nothing is returned (better than leaking
        // every order worldwide).
        let lat = params?.lat;
        let lng = params?.lng;
        if (lat == null || lng == null) {
            const loc = await this.redisLocation.getDriverLocation(driverId).catch(() => null);
            if (loc) { lat = loc.lat; lng = loc.lng; }
        }
        const radiusKm = params?.radiusKm || 20;

        const qb = this.orderRepo
            .createQueryBuilder("order")
            .leftJoinAndSelect("order.merchant", "merchant")
            .leftJoin("merchant.merchantProfile", "profile")
            .addSelect(["profile.businessName", "profile.latitude", "profile.longitude"])
            .where("order.deliveryType = :deliveryType", { deliveryType: DeliveryType.DELIVERY })
            .andWhere("order.status = :status", { status: OrderStatus.READY_FOR_DELIVERY })
            .andWhere("order.driverId IS NULL")
            .orderBy("order.createdAt", "ASC"); // oldest first - FIFO
        if (driverCountry) {
            qb.andWhere("(merchant.country = :driverCountry OR merchant.country IS NULL)", { driverCountry });
        }

        const orders = await qb.getMany();

        // Read once for the whole loop: the patches a driver works are the
        // desk's setting, not a constant, and reading them per order would
        // be one settings query per job on the board.
        const serviceAreas = await conciergeService.serviceAreas();

        // Map to AvailableDelivery with merchant info
        const deliveries: AvailableDelivery[] = [];

        for (const order of orders) {
            // Skip loads this driver's vehicle cannot carry.
            if (!vehicleMeetsTier(driverVehicle, order.requiredVehicleTier)) continue;

            // A concierge pickup is matched by zip, never by distance. These
            // stores are created from a chain and a zip and carry no
            // coordinates at all, so the radius check below would otherwise
            // hide every one of them from every driver.
            const isConcierge = !!order.storeZipCode;
            if (isConcierge) {
                const releasedAt = new Date(order.readyAt ?? order.createdAt);
                if (
                    !conciergeJobVisibleTo(
                        driverZip,
                        order.storeZipCode,
                        releasedAt,
                        new Date(),
                        !!order.conciergeDispatchBoostedAt,
                        serviceAreas,
                    )
                ) {
                    continue;
                }
            }

            // Merchant profile is already left-joined above (businessName + coords),
            // so read it from the loaded relation instead of a per-row query (N+1).
            const merchantProfile = order.merchant?.merchantProfile;

            const merchantLat = merchantProfile?.latitude || null;
            const merchantLng = merchantProfile?.longitude || null;

            // Enforce the radius. If we cannot compute the distance (no driver or
            // merchant coordinates) the order is EXCLUDED, not shown at "0 km".
            const canMeasure =
                lat != null && lng != null && merchantLat != null && merchantLng != null;
            const estimatedDistanceKm = canMeasure
                ? this.haversineDistance(merchantLat!, merchantLng!, lat!, lng!)
                : null;
            if (!isConcierge) {
                if (estimatedDistanceKm === null) continue;
                if (estimatedDistanceKm > radiusKm) continue; // too far - skip
            }

            deliveries.push({
                orderId: order.id,
                orderNumber: order.orderNumber,
                merchantName: merchantProfile?.businessName || "Unknown Merchant",
                merchantLat,
                merchantLng,
                deliveryAddress: order.deliveryAddress,
                deliveryLat: order.deliveryLat,
                deliveryLng: order.deliveryLng,
                estimatedDistanceKm:
                    estimatedDistanceKm === null
                        ? null
                        : Math.round(estimatedDistanceKm * 10) / 10,
                deliveryFee: Number(order.deliveryFee),
                dispatchBoost: Number(order.conciergeDispatchBoost || 0),
                itemCount: Array.isArray(order.items) ? order.items.length : 0,
                currency: order.currency || "GHS",
                createdAt: order.createdAt,
                requiredVehicleTier: order.requiredVehicleTier,
                isConciergePickup: isConcierge,
                storeZipCode: order.storeZipCode,
                storeAddress: order.storeAddress,
                // The confirmation number and the name on the order are what
                // collect a paid bag of shopping. They are deliberately not
                // on an open job that every nearby driver can see: they are
                // handed over once this driver has claimed it.
                conciergeConfirmationCode: null,
                conciergePickupName: null,
                conciergePickupInstructions: order.conciergePickupInstructions,
                conciergeHandoffType: order.conciergeHandoffType,
                deliveryWindowStart: order.deliveryWindowStart,
                deliveryWindowEnd: order.deliveryWindowEnd,
            });
        }

        return deliveries;
    }

    // ── Accept Delivery ─────────────────────────────────────────────

    /**
     * Driver accepts a delivery order.
     * Uses Redis lock to prevent double-accept.
     */
    async acceptDelivery(driverId: string, orderId: string): Promise<Order> {
        // Acquire lock
        const lockKey = DELIVERY_LOCK_KEY(orderId);
        const lockAcquired = await redis.set(lockKey, driverId, "EX", DELIVERY_LOCK_TTL, "NX");
        if (lockAcquired !== "OK") {
            throw new Error("This delivery is being claimed by another driver");
        }

        try {
            const order = await this.orderRepo.findOne({ where: { id: orderId } });

            if (!order) throw new Error("Order not found");

            if (order.deliveryType !== DeliveryType.DELIVERY) {
                throw new Error("This is not a delivery order");
            }

            if (order.status !== OrderStatus.READY_FOR_DELIVERY) {
                throw new Error(`Cannot accept delivery - order status is "${order.status}"`);
            }

            if (order.driverId) {
                throw new Error("This delivery has already been assigned to another driver");
            }

            // Vehicle must be able to carry the load (guards against a stale job list).
            const claimingProfile = await this.driverProfileRepo.findOne({ where: { userId: driverId } });
            if (!vehicleMeetsTier(claimingProfile?.vehicleType || null, order.requiredVehicleTier)) {
                throw new Error(`This order requires a ${order.requiredVehicleTier} or larger vehicle.`);
            }

            // Cash orders add to the driver's outstanding debt (they collect the full
            // amount and owe the merchant's earnings + commission + WHT). Block new cash
            // work once that debt reaches the market cap.
            if (order.paymentMethod === OrderPaymentMethod.CASH) {
                const driver = await this.userRepo.findOne({ where: { id: driverId } });
                const { allowed } = await this.walletService.canAcceptCashJob(driverId, driver?.country || "GH");
                if (!allowed) {
                    throw new Error("Clear your outstanding balance to accept cash jobs.");
                }
            }

            // Assign driver + mint the 4-digit pickup PIN the driver shows the merchant.
            const fromStatus = order.status;
            order.driverId = driverId;
            order.status = OrderStatus.DRIVER_ASSIGNED;

            // A concierge pickup gets no handshake code, and this matters a
            // great deal: the person at the counter works for Walmart, not
            // for us, and updateStatus refuses to mark an order collected
            // while an unverified code exists. Minting one here would leave
            // every one of these jobs permanently stuck at the store with no
            // way for the driver to finish it. The store's own confirmation
            // number is the handshake, and the store checks it when it hands
            // the bag over.
            const isConciergePickup = !!order.storeZipCode;
            order.driverPickupCode = isConciergePickup
                ? null
                : String(Math.floor(1000 + Math.random() * 9000));

            await this.orderRepo.save(order);

            // Count the acceptance (drives the driver acceptance-rate stat, same as rides).
            await AppDataSource.getRepository(DriverProfile).increment({ userId: driverId }, "ridesAccepted", 1).catch(() => {});

            // Tell the driver what they will actually be asked for. The two
            // jobs are different enough that one message cannot serve both.
            await this.notificationService.notify(
                driverId,
                NotificationType.ORDER_PICKED_UP,
                isConciergePickup ? "Pre-paid pickup" : "Your pickup code",
                isConciergePickup
                    ? `Order #${order.orderNumber} is already paid for. Quote the store's confirmation number at the counter. Do not pay or shop.`
                    : `Show code ${order.driverPickupCode} to the merchant to collect order #${order.orderNumber}.`,
                { orderId, driverPickupCode: order.driverPickupCode }
            );
            await this.recordStatusChange(orderId, fromStatus, OrderStatus.DRIVER_ASSIGNED, driverId, "driver", "Driver accepted delivery");

            // Emit WebSocket event for real-time tracking
            emitOrderEvent(orderId, "order:status", {
                orderId,
                status: OrderStatus.DRIVER_ASSIGNED,
                updatedAt: new Date().toISOString(),
            });

            // Notify customer. Milestone two of three on a concierge order,
            // where "a driver is on the way to the merchant" is wrong: there
            // is no merchant, the shopping is already bought, and the thing
            // the customer wants back is the window they chose.
            const window = formatWindowRange(order.deliveryWindowStart, order.deliveryWindowEnd);
            await this.notificationService.notify(
                order.customerId,
                NotificationType.ORDER_PICKED_UP,
                isConciergePickup ? "Driver assigned" : "Driver Assigned! 🚗",
                isConciergePickup
                    ? `A driver is collecting order #${order.orderNumber} from the store now.${window ? ` It arrives between ${window}.` : ""}`
                    : `A driver has been assigned to deliver your order #${order.orderNumber}.`,
                { orderId, orderNumber: order.orderNumber, status: OrderStatus.DRIVER_ASSIGNED }
            );

            // Notify merchant, naming the driver so a merchant request that involves a
            // driver always carries the Order ID + the driver's name.
            const driverName = claimingProfile?.fullName || "A driver";
            await this.notificationService.notify(
                order.merchantId,
                NotificationType.ORDER_PICKED_UP,
                "Driver Assigned",
                `${driverName} has been assigned to pick up order #${order.orderNumber}.`,
                { orderId, orderNumber: order.orderNumber, driverName, status: OrderStatus.DRIVER_ASSIGNED }
            );

            orderEventsTotal.inc({ status: "driver_assigned", type: "delivery" });
            log.info("Delivery accepted", { orderId, driverId });

            return order;
        } finally {
            await redis.del(lockKey);
        }
    }

    /**
     * Driver cancels delivery assignment.
     * Only allowed before the order is PICKED_UP.
     * Resets status to READY_FOR_DELIVERY and notifies merchant.
     */
    async cancelDeliveryAssignment(driverId: string, orderId: string, reason?: string): Promise<Order> {
        const order = await this.orderRepo.findOne({
            where: { id: orderId, driverId },
            relations: { merchant: true },
        });

        if (!order) {
            throw new Error("Order not found or not assigned to you");
        }

        if (order.status !== OrderStatus.DRIVER_ASSIGNED) {
            throw new Error(`Cannot cancel assignment - order status is "${order.status}". You can only cancel before pickup.`);
        }

        const fromStatus = order.status;
        order.driverId = null;
        order.status = OrderStatus.READY_FOR_DELIVERY;

        await this.orderRepo.save(order);
        await this.recordStatusChange(orderId, fromStatus, OrderStatus.READY_FOR_DELIVERY, driverId, "driver", reason || "Driver cancelled assignment");

        // A concierge job dropped at this point leaves shopping we have
        // already paid for sitting on a shelf, so it goes straight back out to
        // the whole area with a little more on it rather than queueing behind
        // the local first refusal all over again.
        const isConciergePickup = !!order.storeZipCode;
        if (isConciergePickup) {
            await conciergeService.redispatchAfterCancel(orderId);
        }

        // Emit WebSocket event for real-time tracking
        emitOrderEvent(orderId, "order:status", {
            orderId,
            status: OrderStatus.READY_FOR_DELIVERY,
            updatedAt: new Date().toISOString(),
        });

        // Notify merchant
        // The merchant of a concierge pickup is a storefront we created, with
        // nobody behind it to read this. The desk hears about it through the
        // queue instead.
        if (!isConciergePickup) {
            await this.notificationService.notify(
                order.merchantId,
                NotificationType.ORDER_CANCELLED,
                "Driver Assignment Cancelled ⚠️",
                `The driver assigned to order #${order.orderNumber} has cancelled. The order is back in the delivery pool.`,
                { orderId, orderNumber: order.orderNumber, status: OrderStatus.READY_FOR_DELIVERY }
            );
        }

        log.info("Delivery assignment cancelled by driver", { orderId, driverId, reason });

        return order;
    }

    // ── Update Delivery Status ──────────────────────────────────────

    /**
     * Driver updates delivery status.
     * Allowed transitions: DRIVER_ASSIGNED → PICKED_UP → IN_TRANSIT → DELIVERED
     */
    async updateDeliveryStatus(
        driverId: string,
        orderId: string,
        newStatus: OrderStatus
    ): Promise<Order> {
        const order = await this.orderRepo.findOne({
            where: { id: orderId, driverId },
        });

        if (!order) throw new Error("Order not found or not assigned to you");

        // Validate allowed transitions for driver
        const allowedTransitions: Record<string, string[]> = {
            [OrderStatus.DRIVER_ASSIGNED]: [OrderStatus.PICKED_UP],
            [OrderStatus.PICKED_UP]: [OrderStatus.IN_TRANSIT],
            [OrderStatus.IN_TRANSIT]: [OrderStatus.DELIVERED],
        };

        const allowed = allowedTransitions[order.status];
        if (!allowed || !allowed.includes(newStatus)) {
            throw new Error(
                `Cannot transition from "${order.status}" to "${newStatus}". Allowed: ${allowed?.join(", ") || "none"}`
            );
        }

        // Enforce the merchant handshake: the driver cannot mark the order picked up
        // or in-transit until the merchant has verified the driver's pickup code.
        if ((newStatus === OrderStatus.PICKED_UP || newStatus === OrderStatus.IN_TRANSIT)
            && order.driverPickupCode && !order.driverPickupVerifiedAt) {
            throw new Error("The merchant must verify your pickup code before you can collect this order.");
        }

        const fromStatus = order.status;
        order.status = newStatus;

        // Set timestamps
        if (newStatus === OrderStatus.PICKED_UP) {
            order.pickedUpAt = new Date();
        } else if (newStatus === OrderStatus.DELIVERED) {
            order.deliveredAt = new Date();
        }

        await this.orderRepo.save(order);
        await this.recordStatusChange(orderId, fromStatus, newStatus, driverId, "driver");

        // Emit WebSocket event for real-time tracking
        emitOrderEvent(orderId, "order:status", {
            orderId,
            status: newStatus,
            updatedAt: new Date().toISOString(),
        });

        // Notify customer on key transitions
        // A concierge order was never "picked up from the merchant": we bought
        // it, a store packed it and a driver collected it, so the sentence has
        // to say something the customer recognises.
        const isConcierge = !!order.storeZipCode;
        const dropBy = order.deliveryWindowEnd
            ? new Date(order.deliveryWindowEnd).toLocaleTimeString("en-US", {
                hour: "numeric",
                minute: "2-digit",
            })
            : null;
        const statusMessages: Record<string, { title: string; body: string; type: NotificationType }> = {
            [OrderStatus.PICKED_UP]: {
                title: isConcierge ? "Collected from the store" : "Order Picked Up! 📦",
                body: isConcierge
                    ? `Order #${order.orderNumber} has been collected and is on its way.${dropBy ? ` With you by ${dropBy}.` : ""}`
                    : `Your order #${order.orderNumber} has been picked up from the merchant and is on the way!`,
                type: NotificationType.ORDER_PICKED_UP,
            },
            [OrderStatus.IN_TRANSIT]: {
                title: "On the way",
                body: isConcierge && dropBy
                    ? `Order #${order.orderNumber} is on its way, with you by ${dropBy}.`
                    : `Your order #${order.orderNumber} is on its way to you!`,
                type: NotificationType.ORDER_IN_TRANSIT,
            },
            [OrderStatus.DELIVERED]: {
                title: "Order Delivered! 🎉",
                body: `Your order #${order.orderNumber} has been delivered. Enjoy!`,
                type: NotificationType.ORDER_DELIVERED,
            },
        };

        const msg = statusMessages[newStatus];
        if (msg) {
            await this.notificationService.notify(
                order.customerId,
                msg.type,
                msg.title,
                msg.body,
                { orderId, orderNumber: order.orderNumber, status: newStatus }
            );
        }

        // Also notify merchant when driver picks up
        if (newStatus === OrderStatus.PICKED_UP) {
            await this.notificationService.notify(
                order.merchantId,
                NotificationType.ORDER_PICKED_UP,
                "Order Picked Up by Driver",
                `Order #${order.orderNumber} has been picked up by the driver.`,
                { orderId, orderNumber: order.orderNumber, status: newStatus }
            );
        }

        orderEventsTotal.inc({ status: newStatus, type: "delivery" });
        log.info("Delivery status updated", { orderId, driverId, fromStatus, newStatus });

        return order;
    }

    // ── Proof of delivery ────────────────────────────────────────────

    /** Store the driver's hand-off photo before completion. */
    async savePodPhoto(driverId: string, orderId: string, photoUrl: string): Promise<Order> {
        const order = await this.orderRepo.findOne({ where: { id: orderId, driverId } });
        if (!order) throw new Error("Order not found or not assigned to you");
        order.podPhotoUrl = photoUrl;
        await this.orderRepo.save(order);
        log.info("Proof-of-delivery photo saved", { orderId, driverId });
        return order;
    }

    // ── Complete Delivery ────────────────────────────────────────────

    /**
     * Driver confirms delivery complete → triggers settlement.
     */
    async completeDelivery(
        driverId: string,
        orderId: string
    ): Promise<{ order: Order; settlement: SettlementResult }> {
        const order = await this.orderRepo.findOne({
            where: { id: orderId, driverId },
        });

        if (!order) throw new Error("Order not found or not assigned to you");

        // Must be in DELIVERED or IN_TRANSIT status
        if (order.status !== OrderStatus.DELIVERED && order.status !== OrderStatus.IN_TRANSIT) {
            throw new Error(
                `Cannot complete delivery - order status is "${order.status}". Must be "delivered" or "in_transit".`
            );
        }

        // The customer's delivery code is the mandatory handover proof. The
        // proof-of-delivery photo is optional (the tester flow is code -> delivered ->
        // payout with no photo step); if a client captures one it is still stored, but a
        // missing photo must never block completion and the driver's payout.
        if (order.requireDeliveryCode && !order.deliveryCodeVerifiedAt) {
            throw new Error("Enter the customer's delivery code before completing.");
        }

        // If still in_transit, transition to delivered first
        if (order.status === OrderStatus.IN_TRANSIT) {
            order.status = OrderStatus.DELIVERED;
            order.deliveredAt = new Date();
            await this.orderRepo.save(order);
            await this.recordStatusChange(orderId, OrderStatus.IN_TRANSIT, OrderStatus.DELIVERED, driverId, "driver", "Driver confirmed delivery");

            // Emit WebSocket event for real-time tracking
            emitOrderEvent(orderId, "order:status", {
                orderId,
                status: OrderStatus.DELIVERED,
                updatedAt: new Date().toISOString(),
            });
        }

        // Trigger settlement
        const settlement = await this.settlementService.settleOrder(orderId, driverId, "driver");

        // If the buyer was referred, their first completed order pays the referrer (idempotent).
        await this.referralService.rewardReferrerOnFirstCompletion(order.customerId).catch(() => {});

        // The same delivery is a qualifying job for a referred driver and for a
        // referred merchant, so each side's partner referral moves forward.
        await this.referralService.recordPartnerJob(driverId).catch(() => {});
        await this.referralService.recordPartnerJob(order.merchantId).catch(() => {});

        // Release the driver back to available (best-effort: the payout is already
        // durable, so a Redis hiccup must never bubble a 400 after the money moved).
        // Mirrors ride-service.completeRide so the driver can take the next request.
        await this.redisLocation.setDriverStatus(driverId, "online").catch((err) =>
            log.warn("Driver status reset failed after delivery completion", { orderId, driverId, error: (err as Error).message })
        );

        // Re-fetch the settled order
        const settledOrder = await this.orderRepo.findOne({ where: { id: orderId } });

        return {
            order: settledOrder || order,
            settlement,
        };
    }

    // ── Verify Delivery Code ────────────────────────────────────────

    /**
     * Driver submits the delivery code given by the customer.
     * Verifies it matches the order's deliveryCode, marks deliveryCodeVerifiedAt,
     * and transitions the order to DELIVERED.
     */
    async verifyDeliveryCode(
        driverId: string,
        orderId: string,
        submittedCode: string
    ): Promise<{ valid: boolean; attemptsRemaining: number; order?: Order }> {
        const order = await this.orderRepo.findOne({
            where: { id: orderId, driverId },
            relations: { customer: true },
        });

        if (!order) throw new Error("Order not found or not assigned to you");
        if (!order.deliveryCode) throw new Error("This order has no delivery code");

        // A driver-handshake delivery sits at PICKED_UP after the merchant releases it
        // (merchant-service.verifyPickupCode), so PICKED_UP must be accepted here or the
        // driver could never enter the customer's code at drop-off.
        const verifiable = [OrderStatus.READY_FOR_DELIVERY, OrderStatus.PICKED_UP, OrderStatus.IN_TRANSIT];
        if (!verifiable.includes(order.status)) {
            throw new Error(`Cannot verify delivery code - order status is "${order.status}"`);
        }

        const key = DELIVERY_CODE_ATTEMPTS_KEY(orderId);
        const attempts = await redis.get(key);
        const currentAttempts = attempts ? parseInt(attempts, 10) : 0;

        if (currentAttempts >= MAX_CODE_ATTEMPTS) {
            throw new Error("Too many verification attempts. Please wait and try again.");
        }

        const valid = submittedCode.toUpperCase().trim() === order.deliveryCode.toUpperCase().trim();

        if (valid) {
            await redis.del(key);
            const fromStatus = order.status;
            order.deliveryCodeVerifiedAt = new Date();
            order.status = OrderStatus.DELIVERED;
            order.deliveredAt = new Date();
            await this.orderRepo.save(order);

            // The handover is committed. Audit + socket are best effort so a failure here
            // never reports a false "invalid code" to the driver (mirrors the Round 20
            // merchant-side hardening).
            try {
                await this.recordStatusChange(orderId, fromStatus, OrderStatus.DELIVERED, driverId, "driver", "Delivery code verified by driver");
                emitOrderEvent(orderId, "order:status", {
                    orderId,
                    status: OrderStatus.DELIVERED,
                    updatedAt: new Date().toISOString(),
                });
            } catch (err) {
                log.warn("Delivery-verify side effects failed (verification already committed)", { orderId, error: (err as Error).message });
            }

            log.info("Delivery code verified successfully", { orderId, driverId });
            return { valid: true, attemptsRemaining: MAX_CODE_ATTEMPTS, order };
        } else {
            const newAttempts = currentAttempts + 1;
            await redis.set(key, newAttempts.toString(), "EX", CODE_ATTEMPTS_TTL);
            log.warn("Invalid delivery code attempt", { orderId, attempt: newAttempts });
            return { valid: false, attemptsRemaining: MAX_CODE_ATTEMPTS - newAttempts };
        }
    }

    // ── Driver Active Delivery ──────────────────────────────────────

    /**
     * Get driver's current active delivery (if any).
     */
    async getActiveDelivery(driverId: string): Promise<Order | null> {
        return this.orderRepo.findOne({
            where: {
                driverId,
                deliveryType: DeliveryType.DELIVERY,
                // Only a live delivery is "active": excluding the terminal statuses
                // stops a finished job from re-hydrating the navigation screen and
                // keeping the driver pinned off the dashboard (mirrors getDriverActiveRide).
                status: Not(In([OrderStatus.DELIVERED, OrderStatus.COMPLETED, OrderStatus.CANCELLED])),
            },
            relations: {
                customer: { buyerProfile: true },
                merchant: { merchantProfile: true },
            },
            order: { createdAt: "DESC" },
        });
    }

    /**
     * Get driver's delivery history.
     */
    async getDeliveryHistory(
        driverId: string,
        params: { page?: number; limit?: number }
    ): Promise<{ deliveries: Order[]; total: number; page: number; limit: number }> {
        const page = params.page || 1;
        const limit = Math.min(params.limit || 20, 50);
        const offset = (page - 1) * limit;

        const [deliveries, total] = await this.orderRepo.findAndCount({
            where: {
                driverId,
                deliveryType: DeliveryType.DELIVERY,
                status: OrderStatus.COMPLETED,
            },
            order: { completedAt: "DESC" },
            skip: offset,
            take: limit,
        });

        return { deliveries, total, page, limit };
    }

    // ── Helpers ──────────────────────────────────────────────────────

    /**
     * Haversine distance in km.
     */
    private haversineDistance(
        lat1: number,
        lng1: number,
        lat2: number,
        lng2: number
    ): number {
        const R = 6371;
        const toRad = (d: number) => (d * Math.PI) / 180;
        const dLat = toRad(lat2 - lat1);
        const dLng = toRad(lng2 - lng1);
        const a =
            Math.sin(dLat / 2) ** 2 +
            Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
        return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    }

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
}
