import { AppDataSource } from "../db/data-source";
import { Between, In, ILike, IsNull, Not, LessThan, EntityManager } from "typeorm";
import { Order, OrderStatus, OrderPaymentStatus, OrderCancelledBy, DeliveryType } from "../models/order";
import { OrderStatusHistory } from "../models/order-status-history";
import { Product } from "../models/product";
import { FulfillmentType, MerchantProfile, MerchantVerificationStatus } from "../models/merchant-profile";
import { ConciergeTier, chainBySlug } from "../config/concierge-chains";
import { MerchantStats } from "../models/merchant-stats";
import { PlatformSettings } from "../models/platform-settings";
import { User, UserStatus } from "../models/user";
import { UserRole, RoleStatus } from "../models/user-role";
import { Role, RoleType } from "../models/role";
import { MerchantCategory } from "../models/merchant-category";
import { ProductCategory } from "../models/product-category";
import { Zone } from "../models/zone";
import { v4 as uuidv4 } from "uuid";
import { Wallet } from "../models/wallet";
import { WalletTransaction } from "../models/wallet-transaction";
import { Ride, RideStatus } from "../models/ride";
import { ServiceBooking, ServiceBookingStatus } from "../models/service-booking";
import { WalletService } from "./wallet-service";
import { ProductService, CreateProductInput } from "./product-service";
import { NotificationService } from "./notification-service";
import { supabaseAdmin } from "../utils/supabase-client";
import { SupportTicket, SupportTicketStatus, SupportTicketPriority } from "../models/support-ticket";
import { SupportTicketMessage } from "../models/support-ticket-message";
import { Payment, PaymentRecordStatus } from "../models/payment";
import type { PaymentService } from "./payment/payment-service";
import { Notification, NotificationType } from "../models/notification";
import { PromoCode } from "../models/promo-code";
import { Banner } from "../models/banner";
import { ReferralCode } from "../models/referral-code";
import { ReferralLink, ReferralStatus } from "../models/referral-link";
import { validatePhoneNumber } from "../utils/phone-validator";
import { Broadcast } from "../models/broadcast";
import { BuyerProfile } from "../models/buyer-profile";
import { DriverProfile } from "../models/driver-profile";
import { UserProfile } from "../models/user-profile";
import { VehiclePricing } from "../models/vehicle-pricing";
import { PlatformWithdrawal } from "../models/platform-withdrawal";
import { createServiceLogger } from "../utils/logger";
import { RedisLocationService } from "./redis-location-service";
import { formatCurrency, currencyForCountry } from "../utils/currency";
import { orderEventsTotal } from "../utils/metrics";
import { getCountryName } from "../utils/country";
import { inferCountryFromPhone } from "../utils/phone";

const log = createServiceLogger("AdminService");

// ── Input / Result Types ────────────────────────────────────────────

export interface AdminOrderFilters {
    status?: OrderStatus;
    merchantId?: string;
    customerId?: string;
    paymentStatus?: OrderPaymentStatus;
    deliveryType?: DeliveryType;
    from?: string; // ISO date
    to?: string;   // ISO date
    page?: number;
    limit?: number;
}

export interface AdminProductFilters {
    merchantId?: string;
    category?: string;
    isActive?: boolean;
    search?: string;
    page?: number;
    limit?: number;
}

export interface AdminPayoutFilters {
    status?: "pending" | "completed" | "rejected";
    page?: number;
    limit?: number;
}

export interface RevenueReportResult {
    period: string;
    totalOrders: number;
    totalRevenue: number;
    totalCommission: number;
    totalServiceFees: number;
    totalDeliveryFees: number;
    totalDiscounts: number;
    totalMerchantEarnings: number;
    platformRevenue: number;
    currency: string;
}

export interface AdminDashboard {
    overview: {
        totalUsers: number;
        totalUsersByCountry: Record<string, number>;
        totalMerchants: number;
        totalMerchantsByCountry: Record<string, number>;
        totalDrivers: number;
        totalDriversByCountry: Record<string, number>;
        totalRiders: number;
        totalRidersByCountry: Record<string, number>;
        activeMerchants: number;
        activeDrivers: number;
        activeDriversByCountry: Record<string, number>;
        driversOnline: number;
        monthlyActiveUsers: number;
        monthlyActiveUsersByCountry: Record<string, number>;
        totalListings: number;
        totalListingsByCountry: Record<string, number>;
        /** buyers + merchants + drivers. Overlapping segments, so NOT a people count. */
        segmentMemberships: number;
        /** Same sum, per country, so the headline tile's drill-down adds up to it. */
        segmentMembershipsByCountry: Record<string, number>;
    };
    today: {
        totalOrders: number;
        totalOrdersByCountry: Record<string, number>;
        totalRides: number;
        orderRevenue: number;
        orderRevenueByCountry: Record<string, number>;
        rideRevenue: number;
        platformFees: number;
        lastOrderTime: Date | null;
        avgCompletionTimeMinutes: number;
        avgCompletionTimeByCountry: Record<string, number>;
    };
    pendingActions: {
        pendingMerchantApprovals: number;
        pendingDriverApprovals: number;
        pendingVerificationsByCountry: Record<string, number>;
        pendingPayouts: number;
        pendingOrders: number;
    };
}

// ── Service ─────────────────────────────────────────────────────────

export class AdminService {
    private orderRepo = AppDataSource.getRepository(Order);
    private historyRepo = AppDataSource.getRepository(OrderStatusHistory);
    private productRepo = AppDataSource.getRepository(Product);
    private productCategoryRepo = AppDataSource.getRepository(ProductCategory);
    private merchantProfileRepo = AppDataSource.getRepository(MerchantProfile);
    private merchantStatsRepo = AppDataSource.getRepository(MerchantStats);
    private settingsRepo = AppDataSource.getRepository(PlatformSettings);
    private userRepo = AppDataSource.getRepository(User);
    private userRoleRepo = AppDataSource.getRepository(UserRole);
    private walletRepo = AppDataSource.getRepository(Wallet);
    private walletTxRepo = AppDataSource.getRepository(WalletTransaction);
    private paymentRepo = AppDataSource.getRepository(Payment);
    private rideRepo = AppDataSource.getRepository(Ride);
    private serviceBookingRepo = AppDataSource.getRepository(ServiceBooking);
    private zoneRepo = AppDataSource.getRepository(Zone);
    private vehiclePricingRepo = AppDataSource.getRepository(VehiclePricing);
    private driverProfileRepo = AppDataSource.getRepository(DriverProfile);

    private walletService = new WalletService();
    private redisLocation = new RedisLocationService();
    private _paymentService?: PaymentService;
    private get paymentService(): PaymentService {
        if (!this._paymentService) {
            const { PaymentService } = require("./payment/payment-service");
            this._paymentService = new PaymentService();
        }
        return this._paymentService!;
    }
    private productService = new ProductService();
    private notificationService = new NotificationService();

    // ════════════════════════════════════════════════════════════════
    //  DASHBOARD
    // ════════════════════════════════════════════════════════════════

    private supportTicketRepo = AppDataSource.getRepository(SupportTicket);
    private ticketMessageRepo = AppDataSource.getRepository(SupportTicketMessage);
    private promoRepo = AppDataSource.getRepository(PromoCode);
    private bannerRepo = AppDataSource.getRepository(Banner);
    private referralCodeRepo = AppDataSource.getRepository(ReferralCode);
    private referralLinkRepo = AppDataSource.getRepository(ReferralLink);
    private broadcastRepo = AppDataSource.getRepository(Broadcast);
    private roleRepo = AppDataSource.getRepository(Role);
    private notificationRepo = AppDataSource.getRepository(Notification);
    private buyerProfileRepo = AppDataSource.getRepository(BuyerProfile);
    private categoryRepo = AppDataSource.getRepository(MerchantCategory);

    /* ================= ADMIN LIVE MAP ================= */

    private nameOfUser(u?: User | null): string {
        if (!u) return "Unknown";
        return u.driverProfile?.fullName || u.buyerProfile?.fullName || u.merchantProfile?.businessName
            || u.userProfile?.fullName || u.email?.split("@")[0] || u.phoneNumber || "Unknown";
    }

    /**
     * Live operational data for the admin analytics map: online drivers (with identity + live coords),
     * active orders/rides (with customer + driver + pickup/dropoff), and headline stats.
     */
    async getMapLive(): Promise<any> {
        // 1. Online drivers from Redis, joined with their identity.
        const states = await this.redisLocation.getOnlineDriverStates();
        let drivers: any[] = [];
        if (states.length) {
            const ids = states.map((s) => s.driverId);
            const users = await this.userRepo.find({ where: { id: In(ids) }, relations: ["driverProfile"] });
            const byId = new Map(users.map((u) => [u.id, u]));
            drivers = states.map((s) => {
                const u = byId.get(s.driverId);
                const dp = u?.driverProfile;
                return {
                    driverId: s.driverId, lat: s.lat, lng: s.lng, heading: s.heading, status: s.status,
                    name: dp?.fullName || u?.phoneNumber || "Driver", phone: u?.phoneNumber || null,
                    vehicleType: dp?.vehicleType || null, vehicleModel: dp?.vehicleModel || null,
                    plateNumber: dp?.plateNumber || null, vehicleColor: dp?.vehicleColor || null,
                    region: dp?.region || null,
                };
            });
        }

        // 2. Active rides (searching -> ongoing) with real pickup/dropoff coordinates.
        const activeRideStatuses = [RideStatus.SEARCHING, RideStatus.ACCEPTED, RideStatus.DRIVER_ENROUTE, RideStatus.ARRIVED, RideStatus.ONGOING];
        const rides = await this.rideRepo.find({
            where: { status: In(activeRideStatuses) },
            relations: ["customer", "customer.buyerProfile", "driver", "driver.driverProfile"],
            order: { createdAt: "DESC" }, take: 200,
        });
        const rideOrders = rides.map((r) => ({
            id: r.id, kind: "ride", status: r.status, vehicleType: r.vehicleType,
            customerName: this.nameOfUser(r.customer), customerPhone: r.customer?.phoneNumber || null,
            driverName: r.driver ? this.nameOfUser(r.driver) : null, driverPhone: r.driver?.phoneNumber || null,
            amount: r.finalFare != null ? Number(r.finalFare) : null, currency: r.currency || null,
            pickup: { lat: Number(r.pickupLat), lng: Number(r.pickupLng), address: r.pickupAddress },
            dropoff: { lat: Number(r.dropoffLat), lng: Number(r.dropoffLng), address: r.dropoffAddress },
        }));

        // 3. Active product orders (delivery type) that have delivery coordinates.
        const activeOrderStatuses = [OrderStatus.ACCEPTED, OrderStatus.PREPARING, OrderStatus.READY_FOR_PICKUP, OrderStatus.READY_FOR_DELIVERY, OrderStatus.DRIVER_ASSIGNED, OrderStatus.PICKED_UP, OrderStatus.IN_TRANSIT];
        const orders = await this.orderRepo.find({
            where: { status: In(activeOrderStatuses) },
            relations: ["customer", "customer.buyerProfile", "driver", "driver.driverProfile", "merchant", "merchant.merchantProfile"],
            order: { createdAt: "DESC" }, take: 200,
        });
        const productOrders = orders.filter((o) => o.deliveryLat != null && o.deliveryLng != null).map((o) => {
            const mp = o.merchant?.merchantProfile;
            return {
                id: o.id, kind: "order", status: o.status,
                customerName: this.nameOfUser(o.customer), customerPhone: o.customer?.phoneNumber || null,
                driverName: o.driver ? this.nameOfUser(o.driver) : null, driverPhone: o.driver?.phoneNumber || null,
                merchantName: mp?.businessName || null,
                amount: o.totalAmount != null ? Number(o.totalAmount) : null, currency: o.currency || null,
                pickup: (mp && mp.latitude != null && mp.longitude != null)
                    ? { lat: Number(mp.latitude), lng: Number(mp.longitude), address: mp.address || mp.businessName || "" } : null,
                dropoff: { lat: Number(o.deliveryLat), lng: Number(o.deliveryLng), address: o.deliveryAddress || "" },
            };
        });

        // 4. Headline stats.
        const [onlineDrivers, merchantsCount, usersCount, usersByCountryRaw] = await Promise.all([
            this.redisLocation.countOnlineDrivers(),
            this.merchantProfileRepo.count(),
            this.userRepo.count(),
            this.userRepo.createQueryBuilder("u").select("u.country", "country").addSelect("COUNT(*)", "count")
                .where("u.country IS NOT NULL AND u.country <> ''").groupBy("u.country").getRawMany(),
        ]);
        const usersByCountry = usersByCountryRaw.map((r) => ({ country: String(r.country), count: Number(r.count) }));

        const allOrders = [...rideOrders, ...productOrders];
        return {
            drivers, orders: allOrders,
            stats: { onlineDrivers, activeOrders: allOrders.length, merchants: merchantsCount, users: usersCount, usersByCountry },
        };
    }

    /** Merchants with coordinates for the admin map (identity + business details). */
    /**
     * Users for the admin live map.
     *
     * Users do not store a location of their own (only a country), so a precise
     * point is derived from the most recent place we actually saw them: the
     * dropoff of their latest order, or the pickup of their latest ride.
     * Everyone else is returned as a per-country tally so the map can still
     * account for the whole user base instead of silently dropping it. No
     * coordinate is ever invented.
     */
    async getMapUsers(): Promise<any> {
        // Latest known coordinate per customer, orders and rides combined.
        const rows: Array<{ userId: string; lat: string; lng: string; source: string; seenAt: Date }> =
            await this.userRepo.query(`
                SELECT DISTINCT ON ("userId") "userId", lat, lng, source, "seenAt"
                FROM (
                    SELECT o."customerId" AS "userId", o."deliveryLat" AS lat, o."deliveryLng" AS lng,
                           'order' AS source, o."createdAt" AS "seenAt"
                    FROM orders o
                    WHERE o."customerId" IS NOT NULL AND o."deliveryLat" IS NOT NULL AND o."deliveryLng" IS NOT NULL
                    UNION ALL
                    SELECT r."customerId", r."pickupLat", r."pickupLng", 'ride', r."createdAt"
                    FROM rides r
                    WHERE r."customerId" IS NOT NULL AND r."pickupLat" IS NOT NULL AND r."pickupLng" IS NOT NULL
                ) pts
                ORDER BY "userId", "seenAt" DESC
            `);

        const located = new Map(rows.map((r) => [r.userId, r]));
        const users = located.size
            ? await this.userRepo.find({
                where: { id: In([...located.keys()]) },
                relations: ["buyerProfile"],
            })
            : [];

        const points = users.map((u) => {
            const p = located.get(u.id)!;
            return {
                id: u.id,
                name: this.nameOfUser(u) || u.phoneNumber || "User",
                phone: u.phoneNumber || null,
                country: u.country || null,
                lat: Number(p.lat),
                lng: Number(p.lng),
                source: p.source,
                lastSeenAt: p.seenAt,
            };
        });

        // Whole-base tally so every user is represented, located or not.
        const byCountryRaw = await this.userRepo.createQueryBuilder("u")
            .select("u.country", "country").addSelect("COUNT(*)", "count")
            .where("u.country IS NOT NULL AND u.country <> ''")
            .groupBy("u.country").getRawMany();

        const totalUsers = await this.userRepo.count();
        return {
            users: points,
            byCountry: byCountryRaw.map((r) => ({ country: String(r.country), count: Number(r.count) })),
            stats: { totalUsers, located: points.length },
        };
    }

    async getMapMerchants(): Promise<any> {
        const profiles = await this.merchantProfileRepo.find({
            where: { latitude: Not(IsNull()), longitude: Not(IsNull()) },
            relations: ["user"], take: 2000,
        });
        const merchants = profiles.map((mp) => ({
            id: mp.userId, businessName: mp.businessName, category: mp.category || null,
            ownerName: mp.user ? this.nameOfUser(mp.user) : null, phone: mp.businessPhone || mp.user?.phoneNumber || null,
            city: mp.region || null, country: mp.user?.country || null, status: mp.status || null,
            address: mp.address || null, lat: Number(mp.latitude), lng: Number(mp.longitude),
        }));
        return { merchants };
    }

    /**
     * Size of a user segment: active accounts that hold the role OR the
     * matching profile.
     *
     * Counting roles alone was wrong twice over. It swept in soft-deleted
     * accounts, which is how "Buyers" came out LARGER than total platform
     * users, and it missed the drift between role assignment and profile
     * creation (drivers with a profile but no driver role were invisible, so
     * the driver tile read ~72 when there were ~108 real drivers).
     *
     * These segments overlap by design: nearly every merchant and driver also
     * holds a buyer role, so they must never be summed to produce a user
     * total. Use totalUsers for that.
     */
    private async countSegment(kind: "buyer" | "merchant" | "driver"): Promise<number> {
        const rows = await this.userRepo.query(
            `SELECT COUNT(*)::int AS count FROM users u
             WHERE u."deletedAt" IS NULL AND ${this.segmentPredicate(kind)}`,
            [kind],
        );
        return Number(rows?.[0]?.count || 0);
    }

    /** Same segment, broken down by country, for the drill-down dialogs. */
    private async segmentByCountry(kind: "buyer" | "merchant" | "driver"): Promise<any[]> {
        return this.userRepo.query(
            `SELECT u.country AS country, COUNT(*)::int AS count FROM users u
             WHERE u."deletedAt" IS NULL AND ${this.segmentPredicate(kind)}
             GROUP BY u.country`,
            [kind],
        );
    }

    private segmentPredicate(kind: "buyer" | "merchant" | "driver"): string {
        const table = { buyer: "buyer_profiles", merchant: "merchant_profiles", driver: "driver_profiles" }[kind];
        return `(EXISTS (SELECT 1 FROM ${table} p WHERE p."userId" = u.id)
              OR EXISTS (SELECT 1 FROM user_roles ur JOIN roles r ON r.id = ur."roleId"
                         WHERE ur."userId" = u.id AND r.name = $1))`;
    }

    async getDashboard(): Promise<AdminDashboard> {
        const today = new Date();
        today.setHours(0, 0, 0, 0);
        const tomorrow = new Date(today);
        tomorrow.setDate(tomorrow.getDate() + 1);

        const thirtyDaysAgo = new Date();
        thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);

        // Overview counts & breakdowns
        const [
            totalUsers,
            totalUsersByCountryRaw,
            totalMerchants,
            totalMerchantsByCountryRaw,
            totalDrivers,
            totalDriversByCountryRaw,
            totalBuyers,
            totalBuyersByCountryRaw,
            activeMerchants,
            activeDrivers,
            activeDriversByCountryRaw,
            monthlyActiveUsers,
            monthlyActiveUsersByCountryRaw,
            totalListings,
            totalListingsByCountryRaw,
            driversOnline
        ] = await Promise.all([
            this.userRepo.count(),
            this.userRepo.createQueryBuilder("u").select("u.country", "country").addSelect("COUNT(u.id)", "count").groupBy("u.country").getRawMany(),
            this.countSegment("merchant"),
            this.segmentByCountry("merchant"),
            this.countSegment("driver"),
            this.segmentByCountry("driver"),
            this.countSegment("buyer"),
            this.segmentByCountry("buyer"),
            this.merchantProfileRepo.count({
                where: { status: MerchantVerificationStatus.APPROVED, isOpen: true },
            }),
            this.userRoleRepo.count({
                where: { role: { name: RoleType.DRIVER }, status: RoleStatus.APPROVED },
                relations: { role: true },
            }),
            this.userRoleRepo.createQueryBuilder("ur")
                .innerJoin("ur.role", "r")
                .innerJoin("ur.user", "u")
                .where("r.name = :name", { name: RoleType.DRIVER })
                .andWhere("ur.status = :status", { status: RoleStatus.APPROVED })
                .select("u.country", "country")
                .addSelect("COUNT(ur.id)", "count")
                .groupBy("u.country")
                .getRawMany(),
            this.userRepo.count({
                where: { updatedAt: Between(thirtyDaysAgo, new Date()) },
            }),
            this.userRepo.createQueryBuilder("u")
                .where("u.updatedAt >= :thirtyDaysAgo", { thirtyDaysAgo })
                .select("u.country", "country")
                .addSelect("COUNT(u.id)", "count")
                .groupBy("u.country")
                .getRawMany(),
            this.productRepo.count(),
            this.productRepo.createQueryBuilder("p")
                .innerJoin("p.merchant", "u")
                .select("u.country", "country")
                .addSelect("COUNT(p.id)", "count")
                .groupBy("u.country")
                .getRawMany(),
            this.redisLocation.countOnlineDrivers().catch(() => 0),
        ]);

        // Today's numbers & breakdowns
        const [todaysOrders, todaysOrdersByCountryRaw, rideRevenueByCountryRaw, orderRevenueByCountryRaw, avgCompByCountryRaw] = await Promise.all([
            this.orderRepo.createQueryBuilder("o")
                .where("o.createdAt >= :today", { today })
                .andWhere("o.createdAt < :tomorrow", { tomorrow })
                .orderBy("o.createdAt", "DESC")
                .getMany(),
            this.orderRepo.createQueryBuilder("o")
                .innerJoin("o.merchant", "u")
                .where("o.createdAt >= :today", { today })
                .andWhere("o.createdAt < :tomorrow", { tomorrow })
                .select("u.country", "country")
                .addSelect("COUNT(o.id)", "count")
                .groupBy("u.country")
                .getRawMany(),
            this.rideRepo.createQueryBuilder("r")
                .innerJoin("r.customer", "u")
                .where("r.createdAt >= :today", { today })
                .andWhere("r.createdAt < :tomorrow", { tomorrow })
                .select("u.country", "country")
                .addSelect('SUM(CAST(r."finalFare" AS DECIMAL))', "revenue")
                .groupBy("u.country")
                .getRawMany(),
            this.orderRepo.createQueryBuilder("o")
                .innerJoin("o.merchant", "u")
                .where("o.createdAt >= :today", { today })
                .andWhere("o.createdAt < :tomorrow", { tomorrow })
                .select("u.country", "country")
                .addSelect('SUM(CAST(o."totalAmount" AS DECIMAL))', "revenue")
                .groupBy("u.country")
                .getRawMany(),
            this.orderRepo.createQueryBuilder("o")
                .innerJoin("o.merchant", "u")
                .where("o.createdAt >= :today", { today })
                .andWhere("o.createdAt < :tomorrow", { tomorrow })
                .andWhere("o.status = :status", { status: OrderStatus.COMPLETED })
                .andWhere('o."deliveredAt" IS NOT NULL')
                .select("u.country", "country")
                .addSelect('AVG(EXTRACT(EPOCH FROM (o."deliveredAt" - o."createdAt")) / 60)', "avg")
                .groupBy("u.country")
                .getRawMany(),
        ]);

        const lastOrderTime = todaysOrders[0]?.createdAt || null;

        const todaysRides = await this.rideRepo
            .createQueryBuilder("r")
            .where("r.createdAt >= :today", { today })
            .andWhere("r.createdAt < :tomorrow", { tomorrow })
            .getMany();

        const orderRevenue = todaysOrders.reduce(
            (sum, o) => sum + Number(o.totalAmount || 0),
            0
        );
        const rideRevenue = todaysRides.reduce(
            (sum, r) => sum + Number((r as any).finalFare || 0),
            0
        );
        const platformFees = todaysOrders.reduce(
            (sum, o) => sum + Number(o.commission || 0) + Number(o.serviceFee || 0),
            0
        );

        // Avg Completion Time for today's completed orders
        const completedOrders = todaysOrders.filter(o => o.status === OrderStatus.COMPLETED && o.deliveredAt);
        const avgCompletionTimeMinutes = completedOrders.length > 0 
            ? completedOrders.reduce((sum, o) => {
                const diff = (new Date(o.deliveredAt!).getTime() - new Date(o.createdAt).getTime()) / (1000 * 60);
                return sum + diff;
              }, 0) / completedOrders.length
            : 0;

        // Pending actions & breakdowns
        const [pendingMerchantApprovals, pendingDriverApprovals, pendingOrders, pendingMerchantsByCountryRaw, pendingDriversByCountryRaw] =
            await Promise.all([
                this.merchantProfileRepo.count({
                    where: { status: MerchantVerificationStatus.PENDING },
                }),
                this.userRoleRepo.count({
                    where: { role: { name: RoleType.DRIVER }, status: RoleStatus.PENDING },
                    relations: { role: true },
                }),
                this.orderRepo.count({
                    where: { status: OrderStatus.PENDING },
                }),
                this.merchantProfileRepo.createQueryBuilder("mp")
                    .innerJoin("mp.user", "u")
                    .where("mp.status = :status", { status: MerchantVerificationStatus.PENDING })
                    .select("u.country", "country")
                    .addSelect("COUNT(mp.id)", "count")
                    .groupBy("u.country")
                    .getRawMany(),
                this.userRoleRepo.createQueryBuilder("ur")
                    .innerJoin("ur.role", "r")
                    .innerJoin("ur.user", "u")
                    .where("r.name = :name", { name: RoleType.DRIVER })
                    .andWhere("ur.status = :status", { status: RoleStatus.PENDING })
                    .select("u.country", "country")
                    .addSelect("COUNT(ur.id)", "count")
                    .groupBy("u.country")
                    .getRawMany(),
            ]);

        // Pending payouts - wallet transactions with payout metadata still pending
        const pendingPayouts = await this.walletTxRepo
            .createQueryBuilder("tx")
            .where("tx.metadata->>'type' = :type", { type: "payout" })
            .andWhere("tx.metadata->>'status' = :status", { status: "pending" })
            .getCount();

        // Helper to format country stats
        const formatStats = (raw: any[], key: string = "count") => {
            const result: Record<string, number> = {};
            raw.forEach(r => {
                const c = getCountryName(r.country);
                result[c] = (result[c] || 0) + Number(r[key]);
            });
            return result;
        };

        /** Adds several per-country maps into one. */
        const sumByCountry = (...maps: Record<string, number>[]) => {
            const result: Record<string, number> = {};
            maps.forEach(m => Object.entries(m).forEach(([c, n]) => {
                result[c] = (result[c] || 0) + Number(n);
            }));
            return result;
        };

        const pendingVerificationsByCountry = formatStats(pendingMerchantsByCountryRaw);
        const driverPending = formatStats(pendingDriversByCountryRaw);
        Object.keys(driverPending).forEach(c => {
            pendingVerificationsByCountry[c] = (pendingVerificationsByCountry[c] || 0) + driverPending[c];
        });

        // Revenue breakdown: merge ride and order revenue by country
        const orderRevByCountry = formatStats(orderRevenueByCountryRaw, "revenue");
        const rideRevByCountry = formatStats(rideRevenueByCountryRaw, "revenue");
        const totalRevByCountry: Record<string, number> = { ...orderRevByCountry };
        Object.keys(rideRevByCountry).forEach(c => {
            totalRevByCountry[c] = (totalRevByCountry[c] || 0) + rideRevByCountry[c];
        });

        return {
            overview: {
                totalUsers,
                totalUsersByCountry: formatStats(totalUsersByCountryRaw),
                totalMerchants,
                totalMerchantsByCountry: formatStats(totalMerchantsByCountryRaw),
                totalDrivers,
                totalDriversByCountry: formatStats(totalDriversByCountryRaw),
                totalRiders: totalBuyers,
                totalRidersByCountry: formatStats(totalBuyersByCountryRaw),
                activeMerchants,
                activeDrivers,
                activeDriversByCountry: formatStats(activeDriversByCountryRaw),
                driversOnline,
                monthlyActiveUsers,
                monthlyActiveUsersByCountry: formatStats(monthlyActiveUsersByCountryRaw),
                totalListings,
                totalListingsByCountry: formatStats(totalListingsByCountryRaw),
                // Buyers/merchants/drivers overlap (nearly every merchant and
                // driver is also a buyer), so this sum is role memberships, not
                // people. Surfaced so the UI can explain why the tiles do not
                // add up to totalUsers instead of looking self-contradictory.
                segmentMemberships: totalBuyers + totalMerchants + totalDrivers,
                // The dashboard headline shows memberships, so its "View by
                // country" drill-down has to be the membership sum too -
                // otherwise the breakdown would total the distinct-account
                // figure and contradict the number above it.
                segmentMembershipsByCountry: sumByCountry(
                    formatStats(totalBuyersByCountryRaw),
                    formatStats(totalMerchantsByCountryRaw),
                    formatStats(totalDriversByCountryRaw),
                ),
            },
            today: {
                totalOrders: todaysOrders.length,
                totalOrdersByCountry: formatStats(todaysOrdersByCountryRaw),
                totalRides: todaysRides.length,
                orderRevenue: Math.round(orderRevenue * 100) / 100,
                orderRevenueByCountry: totalRevByCountry,
                rideRevenue: Math.round(rideRevenue * 100) / 100,
                platformFees: Math.round(platformFees * 100) / 100,
                lastOrderTime,
                avgCompletionTimeMinutes: Math.round(avgCompletionTimeMinutes),
                avgCompletionTimeByCountry: formatStats(avgCompByCountryRaw, "avg"),
            },
            pendingActions: {
                pendingMerchantApprovals,
                pendingDriverApprovals,
                pendingVerificationsByCountry,
                pendingPayouts,
                pendingOrders,
            },
        };
    }

    async getRiderStats() {
        const users = await this.userRepo.find({
            relations: ["buyerProfile", "merchantProfile", "driverProfile", "userProfile", "userRoles", "userRoles.role"],
            order: { createdAt: "DESC" }
        });

        const orderStats = await this.orderRepo.createQueryBuilder("o")
            .select('o."customerId"', "userId")
            .addSelect("COUNT(o.id)", "orderCount")
            .addSelect('SUM(o."totalAmount")', "totalSpent")
            .groupBy('o."customerId"')
            .getRawMany();

        const rideStats = await this.rideRepo.createQueryBuilder("r")
            .select('r."customerId"', "userId")
            .addSelect("COUNT(r.id)", "rideCount")
            .addSelect('SUM(CAST(r."finalFare" AS DECIMAL))', "totalSpent")
            .groupBy('r."customerId"')
            .getRawMany();

        const wallets = await this.walletRepo.find();
        const walletMap = new Map(wallets.map(w => [w.userId, Number(w.balance)]));

        const statsMap: Record<string, { orders: number, rides: number, spent: number }> = {};

        orderStats.forEach(s => {
            if (!statsMap[s.userId]) statsMap[s.userId] = { orders: 0, rides: 0, spent: 0 };
            statsMap[s.userId].orders = Number(s.orderCount);
            statsMap[s.userId].spent += Number(s.totalSpent || 0);
        });

        rideStats.forEach(s => {
            if (!statsMap[s.userId]) statsMap[s.userId] = { orders: 0, rides: 0, spent: 0 };
            statsMap[s.userId].rides = Number(s.rideCount);
            statsMap[s.userId].spent += Number(s.totalSpent || 0);
        });

        return users.map(u => {
            const fullName = u.buyerProfile?.fullName || u.merchantProfile?.businessName || u.driverProfile?.fullName || u.userProfile?.fullName || u.email?.split("@")[0] || u.phoneNumber || "Unknown";
            const names = fullName.split(" ");
            const firstName = names[0] || "";
            const lastName = names.slice(1).join(" ") || "";

            // Country inference logic
            let countryCode = u.country;
            if ((!countryCode || countryCode === "GH") && u.phoneNumber) {
                const inferred = inferCountryFromPhone(u.phoneNumber);
                if (inferred) countryCode = inferred;
            }

            return {
                id: u.id,
                first_name: firstName,
                last_name: lastName,
                full_name: fullName,
                email: u.email,
                phone: u.phoneNumber,
                status: u.status,
                country: getCountryName(countryCode),
                created_date: u.createdAt,
                total_spent: statsMap[u.id]?.spent || 0,
                total_orders: statsMap[u.id]?.orders || 0,
                total_rides: statsMap[u.id]?.rides || 0,
                wallet_balance: walletMap.get(u.id) || 0,
                roles: u.userRoles?.filter(ur => ur.status === RoleStatus.APPROVED).map(ur => ur.role.name) || []
            };
        });
    }

    // ════════════════════════════════════════════════════════════════
    //  ORDERS
    // ════════════════════════════════════════════════════════════════

    async getOrders(filters: AdminOrderFilters) {
        const page = filters.page || 1;
        const limit = Math.min(filters.limit || 20, 100);
        const skip = (page - 1) * limit;

        const qb = this.orderRepo
            .createQueryBuilder("o")
            .leftJoinAndSelect("o.customer", "customer")
            .leftJoinAndSelect("o.merchant", "merchant")
            .leftJoinAndSelect("o.driver", "driver")
            .orderBy("o.createdAt", "DESC")
            .skip(skip)
            .take(limit);

        if (filters.status) qb.andWhere("o.status = :status", { status: filters.status });
        if (filters.merchantId) qb.andWhere("o.merchantId = :merchantId", { merchantId: filters.merchantId });
        if (filters.customerId) qb.andWhere("o.customerId = :customerId", { customerId: filters.customerId });
        if (filters.paymentStatus) qb.andWhere("o.paymentStatus = :ps", { ps: filters.paymentStatus });
        if (filters.deliveryType) qb.andWhere("o.deliveryType = :dt", { dt: filters.deliveryType });
        if (filters.from) qb.andWhere("o.createdAt >= :from", { from: filters.from });
        if (filters.to) qb.andWhere("o.createdAt <= :to", { to: filters.to });

        const [orders, total] = await qb.getManyAndCount();

        return {
            orders: orders.map((o) => ({
                id: o.id,
                orderNumber: o.orderNumber,
                status: o.status,
                paymentStatus: o.paymentStatus,
                paymentMethod: o.paymentMethod,
                deliveryType: o.deliveryType,
                subtotal: o.subtotal,
                totalAmount: o.totalAmount,
                commission: o.commission,
                serviceFee: o.serviceFee,
                deliveryFee: o.deliveryFee,
                merchantEarnings: o.merchantEarnings,
                currency: o.currency,
                customerPhone: o.customer?.phoneNumber,
                merchantPhone: o.merchant?.phoneNumber,
                driverPhone: o.driver?.phoneNumber,
                createdAt: o.createdAt,
            })),
            total,
            page,
            limit,
        };
    }

    async getOrderDetail(orderId: string) {
        const order = await this.orderRepo.findOne({
            where: { id: orderId },
            relations: {
                customer: true,
                merchant: true,
                driver: true,
                statusHistory: true,
            },
        });

        if (!order) throw new Error("Order not found");

        // Load merchant profile for extra details
        const merchantProfile = await this.merchantProfileRepo.findOne({
            where: { userId: order.merchantId },
        });

        return {
            ...order,
            merchantBusinessName: merchantProfile?.businessName || null,
            merchantCategory: merchantProfile?.category || null,
        };
    }

    async overrideOrderStatus(
        orderId: string,
        newStatus: OrderStatus,
        adminId: string,
        note?: string
    ) {
        const order = await this.orderRepo.findOne({ where: { id: orderId } });
        if (!order) throw new Error("Order not found");

        const fromStatus = order.status;
        order.status = newStatus;

        // Update relevant timestamp
        const now = new Date();
        switch (newStatus) {
            case OrderStatus.ACCEPTED: order.acceptedAt = now; break;
            case OrderStatus.PREPARING: order.preparingAt = now; break;
            case OrderStatus.READY_FOR_PICKUP: 
            case OrderStatus.READY_FOR_DELIVERY: 
                order.readyAt = now; 
                break;
            case OrderStatus.PICKED_UP: order.pickedUpAt = now; break;
            case OrderStatus.DELIVERED: order.deliveredAt = now; break;
            case OrderStatus.COMPLETED: order.completedAt = now; break;
            case OrderStatus.CANCELLED: order.cancelledAt = now; order.cancelledBy = OrderCancelledBy.ADMIN; break;
        }

        await this.orderRepo.save(order);

        // Record history
        await this.historyRepo.save(
            this.historyRepo.create({
                orderId,
                fromStatus,
                toStatus: newStatus,
                changedBy: adminId,
                changedByRole: "admin",
                note: note || `Admin override: ${fromStatus} → ${newStatus}`,
            })
        );

        orderEventsTotal.inc({ status: newStatus, type: "admin_override" });
        log.info("Admin order status override", { orderId, fromStatus, toStatus: newStatus, adminId });

        return order;
    }

    async refundOrder(orderId: string, adminId: string, reason?: string) {
        const order = await this.orderRepo.findOne({
            where: { id: orderId },
            relations: { customer: true },
        });
        if (!order) throw new Error("Order not found");

        if (order.status === OrderStatus.REFUNDED) {
            throw new Error("Order has already been refunded");
        }

        const fromStatus = order.status;
        order.status = OrderStatus.REFUNDED;
        order.paymentStatus = OrderPaymentStatus.REFUNDED;
        order.cancelledAt = new Date();
        order.cancelledBy = OrderCancelledBy.ADMIN;
        order.cancellationReason = reason || "Admin refund";

        await this.orderRepo.save(order);

        // Credit customer wallet as refund
        await this.walletService.credit(
            order.customerId,
            Number(order.totalAmount),
            `Refund: Order #${order.orderNumber}`,
            {
                orderId: order.id,
                orderNumber: order.orderNumber,
                type: "refund",
                refundedBy: adminId,
                reason,
            }
        );

        // Record history
        await this.historyRepo.save(
            this.historyRepo.create({
                orderId,
                fromStatus,
                toStatus: OrderStatus.REFUNDED,
                changedBy: adminId,
                changedByRole: "admin",
                note: reason || "Admin-initiated refund",
            })
        );

        // Notify customer
        await this.notificationService.notify(
            order.customerId,
            NotificationType.ORDER_CANCELLED,
            "Order Refunded 💰",
            `Your order #${order.orderNumber} has been refunded. ${formatCurrency(Number(order.totalAmount), order.currency)} has been credited to your wallet.`,
            { orderId, orderNumber: order.orderNumber, amount: Number(order.totalAmount) }
        );

        orderEventsTotal.inc({ status: "refunded", type: "admin_refund" });
        log.info("Admin refund processed", { orderId, amount: order.totalAmount, adminId });

        return order;
    }

    async adminCancelOrder(orderId: string, adminId: string, reason?: string) {
        const order = await this.orderRepo.findOne({
            where: { id: orderId },
            relations: { customer: true },
        });
        if (!order) throw new Error("Order not found");

        if ([OrderStatus.COMPLETED, OrderStatus.REFUNDED, OrderStatus.CANCELLED].includes(order.status)) {
            throw new Error(`Cannot cancel order in "${order.status}" status`);
        }

        const fromStatus = order.status;
        order.status = OrderStatus.CANCELLED;
        order.cancelledAt = new Date();
        order.cancelledBy = OrderCancelledBy.ADMIN;
        order.cancellationReason = reason || "Cancelled by admin";

        await this.orderRepo.save(order);

        await this.historyRepo.save(
            this.historyRepo.create({
                orderId,
                fromStatus,
                toStatus: OrderStatus.CANCELLED,
                changedBy: adminId,
                changedByRole: "admin",
                note: reason || "Admin-initiated cancellation",
            })
        );

        // Notify customer
        await this.notificationService.notify(
            order.customerId,
            NotificationType.ORDER_CANCELLED,
            "Order Cancelled",
            `Your order #${order.orderNumber} has been cancelled. Reason: ${reason || "Administrative action"}`,
            { orderId, orderNumber: order.orderNumber }
        );

        // Notify merchant
        await this.notificationService.notify(
            order.merchantId,
            NotificationType.ORDER_CANCELLED,
            "Order Cancelled by Admin",
            `Order #${order.orderNumber} has been cancelled by admin. Reason: ${reason || "Administrative action"}`,
            { orderId, orderNumber: order.orderNumber }
        );

        orderEventsTotal.inc({ status: "cancelled", type: "admin_cancel" });
        log.info("Admin order cancellation", { orderId, adminId, reason });

        return order;
    }

    // ════════════════════════════════════════════════════════════════
    //  PRODUCTS
    // ════════════════════════════════════════════════════════════════

    async getProducts(filters: AdminProductFilters) {
        const page = filters.page || 1;
        const limit = Math.min(filters.limit || 20, 100);
        const skip = (page - 1) * limit;

        const qb = this.productRepo
            .createQueryBuilder("p")
            .leftJoinAndSelect("p.merchant", "merchant")
            .leftJoin("merchant.merchantProfile", "profile")
            .addSelect(["profile.businessName"])
            .orderBy("p.createdAt", "DESC")
            .withDeleted()
            .skip(skip)
            .take(limit);

        if (filters.merchantId) qb.andWhere("p.merchantId = :mid", { mid: filters.merchantId });
        if (filters.category) qb.andWhere("p.category = :cat", { cat: filters.category });
        if (filters.isActive !== undefined) qb.andWhere("p.isActive = :active", { active: filters.isActive });
        if (filters.search) {
            qb.andWhere("(p.name ILIKE :s OR p.description ILIKE :s)", { s: `%${filters.search}%` });
        }

        const [products, total] = await qb.getManyAndCount();
        return { products, total, page, limit };
    }

    async createProduct(merchantId: string, input: CreateProductInput) {
        // The admin is not held to the merchant category list: see
        // MERCHANT_LISTABLE_CATEGORIES in product-service.
        const product = await this.productService.createProduct(merchantId, input, { allowAnyCategory: true });
        log.info("Admin created product", { productId: product.id, merchantId });
        return product;
    }



    async suspendProduct(productId: string, adminId: string) {
        const product = await this.productRepo.findOne({
            where: { id: productId },
            withDeleted: true,
        });
        if (!product) throw new Error("Product not found");

        product.isActive = false;
        await this.productRepo.save(product);

        // Notify merchant about product suspension
        await this.notificationService.notify(
            product.merchantId,
            NotificationType.PRODUCT_SUSPENDED,
            "Product Suspended",
            `Your product "${product.name}" has been suspended by an admin. Please contact support for details.`,
            { productId: product.id, productName: product.name }
        );

        log.info("Admin suspended product", { productId, adminId });
        return product;
    }

    async reactivateProduct(productId: string, adminId: string) {
        const product = await this.productRepo.findOne({
            where: { id: productId },
            withDeleted: true,
        });
        if (!product) throw new Error("Product not found");

        product.isActive = true;
        product.deletedAt = null; // un-soft-delete if needed
        await this.productRepo.save(product);

        // Notify merchant about product reactivation
        await this.notificationService.notify(
            product.merchantId,
            NotificationType.PRODUCT_REACTIVATED,
            "Product Reactivated ✅",
            `Your product "${product.name}" has been reactivated and is now live again.`,
            { productId: product.id, productName: product.name }
        );

        log.info("Admin reactivated product", { productId, adminId });
        return product;
    }

    async deleteProduct(productId: string, adminId: string) {
        const product = await this.productRepo.findOne({ where: { id: productId } });
        if (!product) throw new Error("Product not found");

        // Notify merchant before deletion
        await this.notificationService.notify(
            product.merchantId,
            NotificationType.PRODUCT_DELETED,
            "Product Removed",
            `Your product "${product.name}" has been removed by an admin. Please contact support if you believe this was a mistake.`,
            { productId: product.id, productName: product.name }
        );

        await this.productRepo.softDelete(productId);
        log.info("Admin deleted product", { productId, adminId });
        return { message: "Product deleted" };
    }

    async updateProduct(
        productId: string,
        data: Partial<Product>,
        adminId: string
    ) {
        const product = await this.productRepo.findOne({
            where: { id: productId },
            withDeleted: true,
        });
        if (!product) throw new Error("Product not found");

        // List of fields admin is allowed to update
        const allowedFields: (keyof Product)[] = [
            "name",
            "description",
            "category",
            "price",
            "compareAtPrice",
            "stockQuantity",
            "isActive",
            "images",
            "tags",
        ];

        for (const field of allowedFields) {
            if (data[field] !== undefined) {
                (product as any)[field] = data[field];
            }
        }

        await this.productRepo.save(product);
        log.info("Admin updated product", { productId, adminId, updatedFields: Object.keys(data) });
        return product;
    }

    // ════════════════════════════════════════════════════════════════
    //  MERCHANTS
    // ════════════════════════════════════════════════════════════════

    async getMerchantDetails(merchantId: string) {
        const profile = await this.merchantProfileRepo.findOne({
            where: { userId: merchantId },
            relations: { user: true },
        });
        if (!profile) throw new Error("Merchant not found");

        const stats = await this.merchantStatsRepo.findOne({
            where: { merchantId },
        });

        const wallet = await this.walletRepo.findOne({
            where: { userId: merchantId },
        });

        const productCount = await this.productRepo.count({
            where: { merchantId },
        });

        const recentOrders = await this.orderRepo.find({
            where: { merchantId },
            order: { createdAt: "DESC" },
            take: 5,
        });

        return {
            profile,
            stats: stats || null,
            wallet: wallet
                ? {
                      balance: Number(wallet.balance),
                      currency: wallet.currency,
                  }
                : null,
            productCount,
            recentOrders,
        };
    }

    async updateMerchantRates(
        merchantId: string,
        rates: {
            commissionRate?: number;
            serviceFeeRate?: number;
            pickupFeeRate?: number;
        },
        adminId: string
    ) {
        const profile = await this.merchantProfileRepo.findOne({
            where: { userId: merchantId },
        });
        if (!profile) throw new Error("Merchant not found");

        if (rates.commissionRate !== undefined) {
            if (rates.commissionRate < 0 || rates.commissionRate > 100)
                throw new Error("commissionRate must be between 0 and 100");
            profile.commissionRate = rates.commissionRate;
        }
        if (rates.serviceFeeRate !== undefined) {
            if (rates.serviceFeeRate < 0 || rates.serviceFeeRate > 100)
                throw new Error("serviceFeeRate must be between 0 and 100");
            profile.serviceFeeRate = rates.serviceFeeRate;
        }
        if (rates.pickupFeeRate !== undefined) {
            if (rates.pickupFeeRate < 0 || rates.pickupFeeRate > 100)
                throw new Error("pickupFeeRate must be between 0 and 100");
            profile.pickupFeeRate = rates.pickupFeeRate;
        }

        await this.merchantProfileRepo.save(profile);

        log.info("Admin updated merchant rates", { merchantId, rates, adminId });
        return profile;
    }

    async suspendMerchant(merchantId: string, adminId: string, reason?: string) {
        const profile = await this.merchantProfileRepo.findOne({
            where: { userId: merchantId },
        });
        if (!profile) throw new Error("Merchant not found");

        profile.status = MerchantVerificationStatus.REJECTED;
        profile.isOpen = false;
        await this.merchantProfileRepo.save(profile);

        // Suspend the user status too
        const user = await this.userRepo.findOne({ where: { id: merchantId } });
        if (user) {
            user.status = UserStatus.SUSPENDED;
            await this.userRepo.save(user);
        }

        // Notify merchant
        await this.notificationService.notify(
            merchantId,
            NotificationType.MERCHANT_SUSPENDED,
            "Account Suspended",
            `Your merchant account has been suspended. ${reason ? `Reason: ${reason}` : "Please contact support for details."}`,
            { reason }
        );

        log.info("Admin suspended merchant", { merchantId, adminId, reason });
        return profile;
    }

    async syncMerchants(adminId: string) {
        const profiles = await this.merchantProfileRepo.find({
            where: { status: MerchantVerificationStatus.APPROVED },
        });

        // Don't crash if role is missing, just log it
        const merchantRole = await this.roleRepo.findOne({ where: { name: RoleType.MERCHANT } });
        
        const results = {
            total: profiles.length,
            fixedRoles: 0,
            fixedStats: 0,
            fixedVisibility: 0,
            errors: [] as string[]
        };

        for (const p of profiles) {
            try {
                // 1. Ensure store is open
                if (!p.isOpen) {
                    p.isOpen = true;
                    await this.merchantProfileRepo.save(p);
                    results.fixedVisibility++;
                }

                // 2. Ensure role exists and is approved
                if (merchantRole) {
                    let userRole = await this.userRoleRepo.findOne({
                        where: { userId: p.userId, roleId: merchantRole.id },
                    });

                    if (!userRole) {
                        userRole = this.userRoleRepo.create({
                            userId: p.userId,
                            roleId: merchantRole.id,
                            status: RoleStatus.APPROVED,
                        });
                        await this.userRoleRepo.save(userRole);
                        results.fixedRoles++;
                    } else if (userRole.status !== RoleStatus.APPROVED) {
                        userRole.status = RoleStatus.APPROVED;
                        await this.userRoleRepo.save(userRole);
                        results.fixedRoles++;
                    }
                }

                // 3. Ensure stats are initialized (use basic columns only to be safe)
                let stats = await this.merchantStatsRepo.findOne({ where: { merchantId: p.userId } });
                if (!stats) {
                    stats = this.merchantStatsRepo.create({
                        merchantId: p.userId,
                        totalOrders: 0,
                        totalRevenue: 0
                    });
                    await this.merchantStatsRepo.save(stats);
                    results.fixedStats++;
                }
            } catch (e) {
                results.errors.push(`Error syncing ${p.businessName}: ${(e as Error).message}`);
                log.error("Sync error", { businessName: p.businessName, error: (e as Error).message });
            }
        }

        log.info("Admin triggered merchant sync", { adminId, results });
        return results;
    }

    private async ensureUserRole(manager: EntityManager, userId: string, roleName: RoleType, status: RoleStatus, updateExisting: boolean = true) {
        let role = await manager.findOne(Role, { where: { name: roleName } });
        if (!role) {
            role = manager.create(Role, {
                name: roleName,
                description: `${roleName} role`
            });
            await manager.save(role);
        }

        let userRole = await manager.findOne(UserRole, {
            where: { userId, roleId: role.id }
        });

        if (!userRole) {
            userRole = manager.create(UserRole, {
                userId,
                roleId: role.id,
                status
            });
            await manager.save(userRole);
        } else if (updateExisting && userRole.status !== status) {
            userRole.status = status;
            await manager.save(userRole);
        }

        return userRole;
    }

    async approveMerchant(inputUserIdOrProfileId: string, adminId: string) {
        let profile = await this.merchantProfileRepo.findOne({
            where: { userId: inputUserIdOrProfileId },
        });

        if (!profile) {
            profile = await this.merchantProfileRepo.findOne({
                where: { id: inputUserIdOrProfileId },
            });
        }

        if (!profile) throw new Error("Merchant not found");
        
        const merchantId = profile.userId;

        await AppDataSource.transaction(async manager => {
            const txProfile = await manager.findOne(MerchantProfile, { where: { id: profile!.id } });
            if (!txProfile) throw new Error("Merchant not found");

            txProfile.status = MerchantVerificationStatus.APPROVED;
            txProfile.isOpen = true;
            await manager.save(txProfile);

            await this.ensureUserRole(manager, merchantId, RoleType.MERCHANT, RoleStatus.APPROVED);

            const user = await manager.findOne(User, { where: { id: merchantId } });
            if (user) {
                if (user.status === UserStatus.SUSPENDED) {
                    user.status = UserStatus.ACTIVE;
                }
                user.activeRole = RoleType.MERCHANT;
                await manager.save(user);
            }

            profile = txProfile;
        });

        // Initialize Stats if not present
        let stats = await this.merchantStatsRepo.findOne({ where: { merchantId } });
        if (!stats) {
            stats = this.merchantStatsRepo.create({
                merchantId,
                totalOrders: 0,
                totalRevenue: 0,
                viewCount: 0,
                averageRating: 0,
                ratingCount: 0,
                totalProducts: 0
            });
            await this.merchantStatsRepo.save(stats);
        }

        const user = await this.userRepo.findOne({ where: { id: merchantId } });
        await this.walletService.createWallet(merchantId, user?.country || "GH");

        // Notify merchant
        await this.notificationService.notify(
            merchantId,
            NotificationType.MERCHANT_APPROVED,
            "Merchant Account Approved! 🎉",
            "Congratulations! Your merchant account has been approved and is now live. You can now start listing products.",
            {}
        );

        log.info("Admin approved merchant", { merchantId, adminId });
        return profile;
    }

    async deleteUser(userId: string, adminId: string) {
        const user = await this.userRepo.findOneBy({ id: userId });
        if (!user) throw new Error("User not found");

        const result = await this.userRepo.remove(user);
        log.info("Admin deleted user account", { userId, adminId, phoneNumber: user.phoneNumber });
        return { success: true, message: `User ${user.phoneNumber} permanently deleted.` };
    }

    async updateMerchantProfile(
        merchantId: string,
        data: Partial<MerchantProfile>,
        adminId: string
    ) {
        const profile = await this.merchantProfileRepo.findOne({
            where: { userId: merchantId },
        });
        if (!profile) throw new Error("Merchant not found");

        // Fields admin can update to clean up unauthorized marketing, plus
        // the fulfilment settings, which only an admin may ever set: a store
        // cannot declare itself one we buy from.
        const allowedFields: (keyof MerchantProfile)[] = [
            "businessName",
            "description",
            "coverImageUrl",
            "category",
            "address",
            "businessEmail",
            "businessPhone",
            "fulfillmentType",
            "storeZipCode",
            "storePickupAddress",
            "conciergePrepMinutes",
            "conciergeTier",
            "conciergeChainSlug",
        ];

        if (
            data.fulfillmentType !== undefined &&
            !Object.values(FulfillmentType).includes(data.fulfillmentType)
        ) {
            throw new Error(
                `fulfillmentType must be one of: ${Object.values(FulfillmentType).join(", ")}`,
            );
        }

        // Without a zip, dispatch cannot give local drivers first refusal and
        // the release step refuses the order anyway. Catching it here means
        // the failure lands on the person setting the store up, not on an
        // operator holding a packed order.
        const nextType = data.fulfillmentType ?? profile.fulfillmentType;
        const nextZip = data.storeZipCode ?? profile.storeZipCode;
        if (nextType === FulfillmentType.CONCIERGE_PICKUP && !nextZip) {
            throw new Error("A concierge pickup store needs a store zip code");
        }

        // Null is a real choice here, not a missing value: it hands the store
        // back to its tier's lead time after someone has overridden it.
        if (data.conciergePrepMinutes !== undefined && data.conciergePrepMinutes !== null) {
            const minutes = Number(data.conciergePrepMinutes);
            if (!Number.isFinite(minutes) || minutes < 0 || minutes > 1440) {
                throw new Error("conciergePrepMinutes must be between 0 and 1440");
            }
            data.conciergePrepMinutes = minutes;
        }

        if (data.conciergeTier !== undefined && data.conciergeTier !== null) {
            if (!Object.values(ConciergeTier).includes(data.conciergeTier)) {
                throw new Error(
                    `conciergeTier must be one of: ${Object.values(ConciergeTier).join(", ")}`,
                );
            }
        }

        // An unknown slug would leave the store pointing at a chain that does
        // not exist, and nothing downstream would be able to tell why its
        // pickup rules were missing.
        if (data.conciergeChainSlug !== undefined && data.conciergeChainSlug !== null) {
            const chain = chainBySlug(data.conciergeChainSlug);
            if (!chain) throw new Error(`Unknown concierge chain: ${data.conciergeChainSlug}`);
            data.conciergeChainSlug = chain.slug;
            // The chain knows its own shelf, so an unstated tier follows it
            // rather than being left for someone to set a second time.
            if (data.conciergeTier === undefined) data.conciergeTier = chain.tier;
        }

        for (const field of allowedFields) {
            if (data[field] !== undefined) {
                (profile as any)[field] = data[field];
            }
        }

        await this.merchantProfileRepo.save(profile);
        log.info("Admin updated merchant profile", { merchantId, adminId, updatedFields: Object.keys(data) });
        return profile;
    }

    async getMerchantOrders(merchantId: string, filters: { status?: OrderStatus; page?: number; limit?: number }) {
        const page = filters.page || 1;
        const limit = Math.min(filters.limit || 20, 100);
        const skip = (page - 1) * limit;

        const qb = this.orderRepo
            .createQueryBuilder("o")
            .leftJoinAndSelect("o.customer", "customer")
            .leftJoinAndSelect("o.driver", "driver")
            .where("o.merchantId = :merchantId", { merchantId })
            .orderBy("o.createdAt", "DESC")
            .skip(skip)
            .take(limit);

        if (filters.status) qb.andWhere("o.status = :status", { status: filters.status });

        const [orders, total] = await qb.getManyAndCount();
        return { orders, total, page, limit };
    }

    async getMerchantFinances(merchantId: string) {
        const wallet = await this.walletRepo.findOne({
            where: { userId: merchantId },
        });

        const profile = await this.merchantProfileRepo.findOne({
            where: { userId: merchantId },
        });

        const stats = await this.merchantStatsRepo.findOne({
            where: { merchantId },
        });

        // Recent transactions
        let recentTransactions: WalletTransaction[] = [];
        if (wallet) {
            recentTransactions = await this.walletTxRepo.find({
                where: { walletId: wallet.id },
                order: { createdAt: "DESC" },
                take: 20,
            });
        }

        // Pending payouts count
        const pendingPayouts = wallet
            ? await this.walletTxRepo
                  .createQueryBuilder("tx")
                  .where("tx.walletId = :wid", { wid: wallet.id })
                  .andWhere("tx.metadata->>'type' = :type", { type: "payout" })
                  .andWhere("tx.metadata->>'status' = :status", { status: "pending" })
                  .getCount()
            : 0;

        return {
            wallet: wallet
                ? { balance: Number(wallet.balance), currency: wallet.currency }
                : null,
            rates: {
                commissionRate: profile?.commissionRate,
                serviceFeeRate: profile?.serviceFeeRate,
                pickupFeeRate: profile?.pickupFeeRate,
            },
            stats: stats
                ? {
                      totalOrders: stats.totalOrders,
                      totalRevenue: Number(stats.totalRevenue),
                  }
                : null,
            pendingPayouts,
            recentTransactions,
        };
    }

    // ════════════════════════════════════════════════════════════════
    //  SERVICES
    // ════════════════════════════════════════════════════════════════

    async getServiceProviders(filters: { search?: string; status?: MerchantVerificationStatus; page?: number; limit?: number }) {
        const page = filters.page || 1;
        const limit = Math.min(filters.limit || 20, 100);
        const skip = (page - 1) * limit;

        const qb = this.merchantProfileRepo
            .createQueryBuilder("mp")
            .leftJoinAndSelect("mp.user", "user")
            .where("mp.category = :cat", { cat: "services" })
            .orderBy("mp.createdAt", "DESC")
            .skip(skip)
            .take(limit);

        if (filters.status) qb.andWhere("mp.status = :status", { status: filters.status });
        if (filters.search) {
            qb.andWhere("(mp.businessName ILIKE :s OR mp.businessEmail ILIKE :s)", { s: `%${filters.search}%` });
        }

        const [providers, total] = await qb.getManyAndCount();
        return { providers, total, page, limit };
    }

    async getServiceBookings(filters: { status?: ServiceBookingStatus; merchantId?: string; page?: number; limit?: number }) {
        const page = filters.page || 1;
        const limit = Math.min(filters.limit || 20, 100);
        const skip = (page - 1) * limit;

        const qb = this.serviceBookingRepo
            .createQueryBuilder("sb")
            .leftJoinAndSelect("sb.customer", "customer")
            .leftJoinAndSelect("sb.merchant", "merchant")
            .leftJoinAndSelect("sb.product", "product")
            .orderBy("sb.createdAt", "DESC")
            .skip(skip)
            .take(limit);

        if (filters.status) qb.andWhere("sb.status = :status", { status: filters.status });
        if (filters.merchantId) qb.andWhere("sb.merchantId = :mid", { mid: filters.merchantId });

        const [bookings, total] = await qb.getManyAndCount();
        return { bookings, total, page, limit };
    }

    async getServiceStats() {
        const totalProviders = await this.merchantProfileRepo.count({ where: { category: "services" } });
        const activeProviders = await this.merchantProfileRepo.count({ 
            where: { category: "services", status: MerchantVerificationStatus.APPROVED } 
        });
        
        const totalBookings = await this.serviceBookingRepo.count();
        const pendingBookings = await this.serviceBookingRepo.count({ 
            where: { status: ServiceBookingStatus.REQUESTED } 
        });

        const providersByCountryRaw = await this.merchantProfileRepo.createQueryBuilder("m")
            .innerJoin("m.user", "u")
            .select("u.country", "country")
            .addSelect("COUNT(m.id)", "count")
            .where("m.category = :cat", { cat: "services" })
            .groupBy("u.country")
            .getRawMany();

        const totalProvidersByCountry: Record<string, number> = {};
        providersByCountryRaw.forEach(r => {
            const country = getCountryName(r.country);
            totalProvidersByCountry[country] = (totalProvidersByCountry[country] || 0) + Number(r.count);
        });

        return {
            totalProviders,
            activeProviders,
            totalBookings,
            pendingBookings,
            totalProvidersByCountry
        };
    }

    async createQuickMerchant(data: { 
        businessName: string; 
        businessEmail: string; 
        category: string; 
        phone: string;
        ownerName?: string;
        address?: string;
        city?: string;
        description?: string;
        coverImageUrl?: string;
        commissionRate?: number;
    }) {
        const userId = uuidv4();
        
        // Create User
        const user = this.userRepo.create({
            id: userId,
            email: data.businessEmail,
            phoneNumber: data.phone,
            status: UserStatus.ACTIVE,
        });
        await this.userRepo.save(user);

        // Create Buyer Profile (for the owner name)
        if (data.ownerName) {
            const buyerProfile = this.buyerProfileRepo.create({
                userId: user.id,
                fullName: data.ownerName,
            });
            await this.buyerProfileRepo.save(buyerProfile);
        }

        // Create Merchant Profile
        const profile = this.merchantProfileRepo.create({
            userId: user.id,
            businessName: data.businessName,
            businessEmail: data.businessEmail,
            businessPhone: data.phone,
            category: data.category,
            status: MerchantVerificationStatus.APPROVED,
            address: data.address || "Quick Created",
            description: data.description,
            coverImageUrl: data.coverImageUrl,
            commissionRate: data.commissionRate,
            isOpen: true,
        });
        await this.merchantProfileRepo.save(profile);

        // Assign Merchant Role
        const role = await this.roleRepo.findOne({ where: { name: RoleType.MERCHANT } });
        if (role) {
            const userRole = this.userRoleRepo.create({
                userId: user.id,
                roleId: role.id,
                status: RoleStatus.APPROVED
            });
            await this.userRoleRepo.save(userRole);
        }

        return { user, profile };
    }

    async approveServiceProvider(merchantId: string, adminId: string) {
        let profile = await this.merchantProfileRepo.findOne({
            where: { userId: merchantId, category: "services" as any },
        });
        if (!profile) throw new Error("Service provider not found");

        const profileId = profile.id;

        await AppDataSource.transaction(async manager => {
            const txProfile = await manager.findOne(MerchantProfile, { where: { id: profileId } });
            if (!txProfile) throw new Error("Service provider not found");

            txProfile.status = MerchantVerificationStatus.APPROVED;
            txProfile.isOpen = true;
            await manager.save(txProfile);

            await this.ensureUserRole(manager, merchantId, RoleType.MERCHANT, RoleStatus.APPROVED);

            const user = await manager.findOne(User, { where: { id: merchantId } });
            if (user) {
                user.activeRole = RoleType.MERCHANT;
                await manager.save(user);
            }

            profile = txProfile;
        });

        const user = await this.userRepo.findOne({ where: { id: merchantId } });
        await this.walletService.createWallet(merchantId, user?.country || "GH");

        // Notify service provider
        await this.notificationService.notify(
            merchantId,
            NotificationType.MERCHANT_APPROVED,
            "Service Provider Approved! 🎉",
            "Congratulations! Your service provider account has been approved. You can now start listing your services.",
            {}
        );

        log.info("Admin approved service provider", { merchantId, adminId });
        return profile;
    }

    // ════════════════════════════════════════════════════════════════
    //  PAYOUTS
    // ════════════════════════════════════════════════════════════════

    async getPayouts(filters: AdminPayoutFilters) {
        const page = filters.page || 1;
        const limit = Math.min(filters.limit || 20, 100);
        const skip = (page - 1) * limit;

        const qb = this.walletTxRepo
            .createQueryBuilder("tx")
            .leftJoinAndSelect("tx.wallet", "wallet")
            .leftJoinAndSelect("wallet.user", "user")
            .where("tx.metadata->>'type' = :type", { type: "payout" })
            .orderBy("tx.createdAt", "DESC")
            .skip(skip)
            .take(limit);

        if (filters.status) {
            qb.andWhere("tx.metadata->>'status' = :status", { status: filters.status });
        }

        const [payouts, total] = await qb.getManyAndCount();

        return {
            payouts: payouts.map((tx) => ({
                id: tx.id,
                reference: tx.reference,
                amount: Number(tx.amount),
                description: tx.description,
                status: tx.metadata?.status || "unknown",
                payoutMethod: tx.metadata?.payoutMethod || "unknown",
                accountNumber: tx.metadata?.accountNumber || "unknown",
                // On-demand (automated) payouts itemize the fee/net + who requested it.
                gross: Number(tx.metadata?.gross ?? tx.amount),
                fee: tx.metadata?.fee != null ? Number(tx.metadata.fee) : null,
                net: tx.metadata?.net != null ? Number(tx.metadata.net) : null,
                role: tx.metadata?.role || null,
                userId: tx.wallet?.userId,
                userPhone: tx.wallet?.user?.phoneNumber,
                currency: tx.wallet?.currency,
                createdAt: tx.createdAt,
                metadata: tx.metadata,
            })),
            total,
            page,
            limit,
        };
    }

    async approvePayout(payoutId: string, adminId: string) {
        const tx = await this.walletTxRepo.findOne({
            where: { id: payoutId },
            relations: { wallet: true },
        });
        if (!tx) throw new Error("Payout not found");

        if (tx.metadata?.type !== "payout") {
            throw new Error("Transaction is not a payout request");
        }
        if (tx.metadata?.status === "completed") {
            throw new Error("Payout has already been completed");
        }
        if (tx.metadata?.status === "rejected") {
            throw new Error("Payout has already been rejected");
        }

        // Disburse the money via Paystack transfer to the merchant's stored recipient.
        // The wallet was already debited at request time, so we only move the payout to
        // "completed" when the transfer is accepted; otherwise it stays pending with the
        // provider error recorded so an admin can retry once the cause is fixed.
        if (tx.wallet?.userId) {
            const transfer = await this.walletService.initiatePayoutTransfer(tx.wallet.userId, {
                amount: Number(tx.amount),
                reference: `payout_${tx.reference}`,
                reason: `Velo payout ${tx.reference}`,
            });
            if (!transfer.success) {
                tx.metadata = {
                    ...tx.metadata,
                    lastError: transfer.message || "Transfer failed",
                    lastAttemptBy: adminId,
                    lastAttemptAt: new Date().toISOString(),
                };
                await this.walletTxRepo.save(tx);
                throw new Error(`Payout transfer failed: ${transfer.message || "unknown error"}`);
            }
        }

        // Mark as completed
        tx.metadata = {
            ...tx.metadata,
            status: "completed",
            approvedBy: adminId,
            approvedAt: new Date().toISOString(),
        };
        await this.walletTxRepo.save(tx);

        // Notify merchant
        if (tx.wallet?.userId) {
            await this.notificationService.notify(
                tx.wallet.userId,
                NotificationType.PAYOUT_COMPLETED,
                "Payout Approved! 💰",
                `Your payout of ${formatCurrency(Number(tx.amount), tx.wallet.currency || "GHS")} has been approved and is being processed.`,
                { payoutId: tx.id, amount: Number(tx.amount) }
            );
        }

        log.info("Admin approved payout", { payoutId, adminId, amount: tx.amount });
        return tx;
    }

    async rejectPayout(payoutId: string, adminId: string, reason?: string) {
        const tx = await this.walletTxRepo.findOne({
            where: { id: payoutId },
            relations: { wallet: true },
        });
        if (!tx) throw new Error("Payout not found");

        if (tx.metadata?.type !== "payout") {
            throw new Error("Transaction is not a payout request");
        }
        if (tx.metadata?.status === "completed") {
            throw new Error("Cannot reject a completed payout");
        }
        if (tx.metadata?.status === "rejected") {
            throw new Error("Payout has already been rejected");
        }

        // Refund the debited amount back to wallet
        if (tx.wallet?.userId) {
            await this.walletService.credit(
                tx.wallet.userId,
                Number(tx.amount),
                `Payout rejected - refund: ${tx.reference}`,
                {
                    type: "payout_refund",
                    originalPayoutId: tx.id,
                    rejectedBy: adminId,
                    reason,
                }
            );
        }

        // Mark as rejected
        tx.metadata = {
            ...tx.metadata,
            status: "rejected",
            rejectedBy: adminId,
            rejectedAt: new Date().toISOString(),
            rejectionReason: reason,
        };
        await this.walletTxRepo.save(tx);

        // Notify merchant
        if (tx.wallet?.userId) {
            await this.notificationService.notify(
                tx.wallet.userId,
                NotificationType.PAYOUT_COMPLETED,
                "Payout Rejected",
                `Your payout request for ${formatCurrency(Number(tx.amount), tx.wallet.currency || "GHS")} was rejected. ${reason ? `Reason: ${reason}` : ""} The amount has been refunded to your wallet.`,
                { payoutId: tx.id, amount: Number(tx.amount), reason }
            );
        }

        log.info("Admin rejected payout", { payoutId, adminId, reason });
        return tx;
    }

    // ════════════════════════════════════════════════════════════════
    //  PLATFORM SETTINGS
    // ════════════════════════════════════════════════════════════════

    async getSettings() {
        const settings = await this.settingsRepo.find({
            order: { country: "ASC" },
        });
        return settings;
    }

    async updateSettings(
        country: string,
        data: Partial<{
            currency: string;
            minimumOrderValue: number;
            defaultCommissionRate: number;
            defaultServiceFeeRate: number;
            serviceFeeMaxCap: number;
            smallOrderFee: number;
            smallOrderThreshold: number;
            /** The higher floor that applies at a concierge store. */
            conciergeMinimumOrder: number;
            /** Above this, a first concierge order waits to be checked. */
            conciergeVerifyFirstOrderOver: number;
            defaultPickupFeeRate: number;
            deliveryBaseFee: number;
            deliveryPerKmFee: number;
            driverDeliveryFeeShare: number;
            rideCommissionRate: number;
            riderServiceFee: number;
            maxSurgeMultiplier: number;
            whtRate: number;
            cashDebtCap: number;
            vatOnCommissionRate: number;
            deliveryTotalCommissionRate: number;
            deliveryRidePortionRate: number;
            deliveryServicePortionRate: number;
            serviceCommissionRate: number;
            serviceBookingFee: number;
            serviceBookingFeeRate: number;
            serviceTravelPerKmUsd: number;
            serviceTravelPerMinUsd: number;
            lateCancellationFee: number;
            lateCancellationFeeMax: number;
            cancellationWindowMinutes: number;
            referralRewardAmount: number;
            referralRefereeReward: number;
            partnerReferralRewardAmount: number;
            partnerReferralThreshold: number;
            leaderboardLimit: number;
            usdExchangeRate: number;
            paymentProcessingFeeRate: number;
            paymentProcessingFeeFixed: number;
            shopDutyRate: number;
            shopProcessingFeeRate: number;
            shopProcessingFeeFixed: number;
            shopMaxShippingUsd: number;
            shopMaxShippingRatio: number;
            isGlobalSurgeActive: boolean;
            globalSurgeMultiplier: number;
            ridesEnabled: boolean;
            deliveryEnabled: boolean;
            /** Where merchants list their own goods. Elsewhere they apply. */
            merchantCountries: string;
            conciergeContactEmail: string;
            conciergeContactPhone: string | null;
            identityVerificationEnabled: boolean;
            identityVerificationRoles: string;
            identityVerificationDailyCap: number;
            isActive: boolean;
        }>,
        adminId: string
    ) {
        let settings = await this.settingsRepo.findOne({ where: { country } });

        if (!settings) {
            // Create new country config
            settings = this.settingsRepo.create({ country, ...data } as PlatformSettings);
        } else {
            // Update existing
            Object.assign(settings, data);
        }

        await this.settingsRepo.save(settings);

        log.info("Admin updated platform settings", { country, data, adminId });
        return settings;
    }

    async getWallets(limit: number = 100, offset: number = 0) {
        const [wallets, total] = await this.walletRepo.findAndCount({
            relations: ["user"],
            order: { createdAt: "DESC" },
            take: limit,
            skip: offset,
        });

        return { wallets, total };
    }

    async getWalletTransactions(userId: string, limit: number = 50, offset: number = 0) {
        const wallet = await this.walletRepo.findOne({ where: { userId } });
        if (!wallet) throw new Error("Wallet not found");

        const [transactions, total] = await this.walletTxRepo.findAndCount({
            where: { walletId: wallet.id },
            order: { createdAt: "DESC" },
            take: limit,
            skip: offset,
        });

        return { transactions, total, wallet };
    }

    async getAllTransactions(limit: number = 50, offset: number = 0) {
        const [transactions, total] = await this.walletTxRepo.findAndCount({
            relations: ["wallet", "wallet.user"],
            order: { createdAt: "DESC" },
            take: limit,
            skip: offset,
        });

        return { transactions, total };
    }

    // ════════════════════════════════════════════════════════════════
    //  DRIVER OFF-BOARDING (flag -> 6h -> auto-suspend)
    // ════════════════════════════════════════════════════════════════

    /** Flag a driver (e.g. failed-delivery dispute). Auto-suspends if not cleared in 6h. */
    async flagDriver(driverUserId: string, reason: string) {
        const profile = await this.driverProfileRepo.findOne({ where: { userId: driverUserId } });
        if (!profile) throw new Error("Driver profile not found");
        profile.flaggedAt = new Date();
        profile.flagReason = reason;
        await this.driverProfileRepo.save(profile);
        this.notificationService
            .notify(driverUserId, NotificationType.SYSTEM, "Account flagged ⚠️",
                `Your account was flagged: ${reason}. Resolve this with support within 6 hours or it will be suspended.`,
                { flagReason: reason })
            .catch(() => {});
        log.warn("Driver flagged", { driverUserId, reason });
        return profile;
    }

    async clearDriverFlag(driverUserId: string) {
        const profile = await this.driverProfileRepo.findOne({ where: { userId: driverUserId } });
        if (!profile) throw new Error("Driver profile not found");
        profile.flaggedAt = null;
        profile.flagReason = null;
        await this.driverProfileRepo.save(profile);
        log.info("Driver flag cleared", { driverUserId });
        return profile;
    }

    async getFlaggedDrivers() {
        return this.driverProfileRepo.find({
            where: { flaggedAt: Not(IsNull()) },
            relations: ["user"],
            order: { flaggedAt: "ASC" },
        });
    }

    /** Auto-suspend drivers flagged more than 6 hours ago. Returns count suspended. */
    async suspendExpiredFlaggedDrivers(hours = 6): Promise<number> {
        const cutoff = new Date(Date.now() - hours * 60 * 60 * 1000);
        const expired = await this.driverProfileRepo.find({
            where: { flaggedAt: LessThan(cutoff) },
            relations: ["user"],
        });
        let suspended = 0;
        for (const profile of expired) {
            try {
                if (profile.user && profile.user.status !== UserStatus.SUSPENDED) {
                    profile.user.status = UserStatus.SUSPENDED;
                    await this.userRepo.save(profile.user);
                    this.notificationService
                        .notify(profile.userId, NotificationType.SYSTEM, "Account suspended",
                            "Your account has been suspended after an unresolved flag. Contact support to appeal.",
                            {})
                        .catch(() => {});
                    suspended++;
                }
            } catch (err) {
                log.warn("Auto-suspend failed for a driver", { userId: profile.userId, error: (err as Error).message });
            }
        }
        return suspended;
    }

    // ════════════════════════════════════════════════════════════════
    //  GATEWAY PAYMENTS (Paystack / Stripe)
    // ════════════════════════════════════════════════════════════════

    async getGatewayPayments(filters: {
        provider?: string; status?: string; method?: string;
        from?: string; to?: string; search?: string;
        page?: number; limit?: number;
    }) {
        const page = Math.max(1, Number(filters.page) || 1);
        const limit = Math.min(200, Number(filters.limit) || 50);
        const qb = this.paymentRepo.createQueryBuilder("p")
            .leftJoinAndSelect("p.user", "user")
            .orderBy("p.createdAt", "DESC")
            .skip((page - 1) * limit)
            .take(limit);

        if (filters.provider) qb.andWhere("p.provider = :provider", { provider: filters.provider });
        if (filters.status) qb.andWhere("p.status = :status", { status: filters.status });
        if (filters.method) qb.andWhere("p.method = :method", { method: filters.method });
        if (filters.from) qb.andWhere("p.createdAt >= :from", { from: filters.from });
        if (filters.to) qb.andWhere("p.createdAt <= :to", { to: filters.to });
        if (filters.search) {
            qb.andWhere(
                "(p.providerRef ILIKE :s OR p.metadata ->> 'reference' ILIKE :s OR user.email ILIKE :s OR user.phoneNumber ILIKE :s OR user.name ILIKE :s)",
                { s: `%${filters.search}%` }
            );
        }
        const [items, total] = await qb.getManyAndCount();
        return { items, total, page, limit };
    }

    /** Re-verify a stuck payment with the provider (also advances its ride/order). */
    async reverifyGatewayPayment(paymentId: string) {
        const payment = await this.paymentRepo.findOne({ where: { id: paymentId } });
        if (!payment) throw new Error("Payment not found");
        const reference = (payment.metadata as any)?.reference;
        if (!reference) throw new Error("Payment has no provider reference");
        return this.paymentService.confirmPayment(reference);
    }

    /** Refund a successful gateway payment to the customer's wallet. */
    async refundGatewayPaymentToWallet(paymentId: string, adminId: string) {
        const payment = await this.paymentRepo.findOne({ where: { id: paymentId } });
        if (!payment) throw new Error("Payment not found");
        if (payment.status !== PaymentRecordStatus.SUCCESS) throw new Error("Only successful payments can be refunded");

        if (payment.rideId) {
            await this.paymentService.refundRidePayment(payment.rideId);
        } else {
            await this.walletService.credit(
                payment.userId, Number(payment.amount),
                "Gateway payment refund",
                { paymentId: payment.id, providerRef: payment.providerRef, refundedBy: adminId }
            );
            payment.status = PaymentRecordStatus.REFUNDED;
            await this.paymentRepo.save(payment);
        }
        log.info("Gateway payment refunded to wallet", { paymentId, adminId });
        return this.paymentRepo.findOne({ where: { id: paymentId } });
    }

    // ════════════════════════════════════════════════════════════════
    //  REPORTS
    // ════════════════════════════════════════════════════════════════

    async getRevenueReport(from: string, to: string) {
        const orders = await this.orderRepo
            .createQueryBuilder("o")
            .where("o.createdAt >= :from", { from })
            .andWhere("o.createdAt <= :to", { to })
            .andWhere("o.status NOT IN (:...exclude)", {
                exclude: [OrderStatus.CANCELLED, OrderStatus.REFUNDED],
            })
            .getMany();

        const totalOrders = orders.length;
        const totalRevenue = orders.reduce((s, o) => s + Number(o.totalAmount || 0), 0);
        const totalCommission = orders.reduce((s, o) => s + Number(o.commission || 0), 0);
        const totalServiceFees = orders.reduce((s, o) => s + Number(o.serviceFee || 0), 0);
        const totalDeliveryFees = orders.reduce((s, o) => s + Number(o.deliveryFee || 0), 0);
        const totalDiscounts = orders.reduce((s, o) => s + Number(o.discountAmount || 0), 0);
        const totalMerchantEarnings = orders.reduce((s, o) => s + Number(o.merchantEarnings || 0), 0);
        const platformRevenue = totalCommission + totalServiceFees;

        return {
            period: `${from} to ${to}`,
            totalOrders,
            totalRevenue: Math.round(totalRevenue * 100) / 100,
            totalCommission: Math.round(totalCommission * 100) / 100,
            totalServiceFees: Math.round(totalServiceFees * 100) / 100,
            totalDeliveryFees: Math.round(totalDeliveryFees * 100) / 100,
            totalDiscounts: Math.round(totalDiscounts * 100) / 100,
            totalMerchantEarnings: Math.round(totalMerchantEarnings * 100) / 100,
            platformRevenue: Math.round(platformRevenue * 100) / 100,
            currency: "GHS", // TODO: multi-currency
        } as RevenueReportResult;
    }

    /**
     * Comprehensive financial overview - real data from orders + rides + payouts
     * Used by admin Earnings/Revenue page to show actual platform earnings
     */
    async getFinancialOverview(from?: string, to?: string) {
        const r = (n: number) => Math.round(n * 100) / 100;

        // Default: last 90 days if no range given
        const now = new Date();
        const fromDate = from ? new Date(from) : new Date(now.getFullYear(), now.getMonth() - 3, 1);
        const toDate = to ? new Date(to) : now;

        // Today boundaries
        const todayStart = new Date(); todayStart.setHours(0, 0, 0, 0);
        const todayEnd = new Date(); todayEnd.setHours(23, 59, 59, 999);

        // This month boundaries
        const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
        const monthEnd = now;

        // ── ORDER data (completed / delivered) ──
        const orderQb = this.orderRepo.createQueryBuilder("o")
            .where("o.createdAt >= :from", { from: fromDate })
            .andWhere("o.createdAt <= :to", { to: toDate })
            .andWhere("o.status NOT IN (:...exclude)", {
                exclude: [OrderStatus.CANCELLED, OrderStatus.REFUNDED],
            });

        const orders = await orderQb.getMany();

        const orderTotals = {
            count: orders.length,
            gmv: orders.reduce((s, o) => s + Number(o.totalAmount || 0), 0),
            subtotal: orders.reduce((s, o) => s + Number(o.subtotal || 0), 0),
            commission: orders.reduce((s, o) => s + Number(o.commission || 0), 0),
            serviceFee: orders.reduce((s, o) => s + Number(o.serviceFee || 0), 0),
            smallOrderFee: orders.reduce((s, o) => s + Number(o.smallOrderFee || 0), 0),
            deliveryFee: orders.reduce((s, o) => s + Number(o.deliveryFee || 0), 0),
            discount: orders.reduce((s, o) => s + Number(o.discountAmount || 0), 0),
            merchantEarnings: orders.reduce((s, o) => s + Number(o.merchantEarnings || 0), 0),
        };

        // ── RIDE data (completed) ──
        const rideQb = this.rideRepo.createQueryBuilder("r")
            .where("r.createdAt >= :from", { from: fromDate })
            .andWhere("r.createdAt <= :to", { to: toDate })
            .andWhere("r.status = :status", { status: RideStatus.COMPLETED });

        const rides = await rideQb.getMany();

        const rideTotals = {
            count: rides.length,
            totalFares: rides.reduce((s, r) => s + Number(r.finalFare || 0), 0),
            commission: rides.reduce((s, r) => s + Number(r.commission || 0), 0),
            riderServiceFee: rides.reduce((s, r) => s + Number(r.riderServiceFee || 0), 0),
            driverPayout: rides.reduce((s, r) => s + Number(r.driverPayout || 0), 0),
            surgeAmount: rides.reduce((s, r) => s + Number(r.surgeAmount || 0), 0),
        };

        // ── TODAY's slice ──
        const todayOrders = orders.filter(o => new Date(o.createdAt) >= todayStart && new Date(o.createdAt) <= todayEnd);
        const todayRides = rides.filter(r => new Date(r.createdAt) >= todayStart && new Date(r.createdAt) <= todayEnd);
        const today = {
            orderRevenue: todayOrders.reduce((s, o) => s + Number(o.totalAmount || 0), 0),
            orderCommission: todayOrders.reduce((s, o) => s + Number(o.commission || 0) + Number(o.serviceFee || 0) + Number(o.smallOrderFee || 0), 0),
            rideRevenue: todayRides.reduce((s, r) => s + Number(r.finalFare || 0), 0),
            rideCommission: todayRides.reduce((s, r) => s + Number(r.commission || 0) + Number(r.riderServiceFee || 0), 0),
            orderCount: todayOrders.length,
            rideCount: todayRides.length,
        };

        // ── THIS MONTH's slice ──
        const monthOrders = orders.filter(o => new Date(o.createdAt) >= monthStart && new Date(o.createdAt) <= monthEnd);
        const monthRides = rides.filter(r => new Date(r.createdAt) >= monthStart && new Date(r.createdAt) <= monthEnd);
        const thisMonth = {
            orderRevenue: monthOrders.reduce((s, o) => s + Number(o.totalAmount || 0), 0),
            orderCommission: monthOrders.reduce((s, o) => s + Number(o.commission || 0) + Number(o.serviceFee || 0) + Number(o.smallOrderFee || 0), 0),
            rideRevenue: monthRides.reduce((s, r) => s + Number(r.finalFare || 0), 0),
            rideCommission: monthRides.reduce((s, r) => s + Number(r.commission || 0) + Number(r.riderServiceFee || 0), 0),
            orderCount: monthOrders.length,
            rideCount: monthRides.length,
        };

        // ── PLATFORM take (what YOU keep) ──
        const orderPlatformTake = orderTotals.commission + orderTotals.serviceFee + orderTotals.smallOrderFee;
        const ridePlatformTake = rideTotals.commission + rideTotals.riderServiceFee;
        const totalPlatformTake = orderPlatformTake + ridePlatformTake;

        // ── PAYOUTS to drivers & merchants ──
        const driverPayoutsOwed = rideTotals.driverPayout;
        // Merchant payouts = merchantEarnings
        const merchantPayoutsOwed = orderTotals.merchantEarnings;

        // ── WITHDRAWAL history ──
        const withdrawalRepo = AppDataSource.getRepository(PlatformWithdrawal);
        const withdrawals = await withdrawalRepo.find({ order: { createdAt: "DESC" } });

        const totalWithdrawn = withdrawals
            .filter(w => w.status === "completed")
            .reduce((s, w) => s + Number(w.amount || 0), 0);
        const pendingWithdrawals = withdrawals
            .filter(w => w.status === "pending")
            .reduce((s, w) => s + Number(w.amount || 0), 0);

        // Available to withdraw from Paystack = total platform take - already withdrawn - pending
        const availableToWithdraw = totalPlatformTake - totalWithdrawn - pendingWithdrawals;

        // ── PAYOUT REQUESTS from drivers/merchants (wallet debits tagged as "payout") ──
        const pendingPayoutRequests = await this.walletTxRepo
            .createQueryBuilder("tx")
            .leftJoinAndSelect("tx.wallet", "w")
            .leftJoinAndSelect("w.user", "u")
            .where("tx.metadata->>'type' = :type", { type: "payout" })
            .andWhere("tx.metadata->>'status' = :status", { status: "pending" })
            .orderBy("tx.createdAt", "DESC")
            .getMany();

        // ── DAILY BREAKDOWN (last 30 days) ──
        const thirtyDaysAgo = new Date();
        thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);

        const dailyOrderRevenue = await this.orderRepo.createQueryBuilder("o")
            .select("DATE(o.\"createdAt\")", "date")
            .addSelect("COUNT(o.id)", "count")
            .addSelect("COALESCE(SUM(CAST(o.\"totalAmount\" AS DECIMAL)), 0)", "revenue")
            .addSelect("COALESCE(SUM(CAST(o.commission AS DECIMAL) + CAST(o.\"serviceFee\" AS DECIMAL) + CAST(o.\"smallOrderFee\" AS DECIMAL)), 0)", "platformTake")
            .where("o.\"createdAt\" >= :from", { from: thirtyDaysAgo })
            .andWhere("o.status NOT IN (:...exclude)", { exclude: [OrderStatus.CANCELLED, OrderStatus.REFUNDED] })
            .groupBy("DATE(o.\"createdAt\")")
            .orderBy("date", "ASC")
            .getRawMany();

        const dailyRideRevenue = await this.rideRepo.createQueryBuilder("r")
            .select("DATE(r.\"createdAt\")", "date")
            .addSelect("COUNT(r.id)", "count")
            .addSelect("COALESCE(SUM(CAST(r.\"finalFare\" AS DECIMAL)), 0)", "revenue")
            .addSelect("COALESCE(SUM(CAST(r.commission AS DECIMAL) + CAST(r.\"riderServiceFee\" AS DECIMAL)), 0)", "platformTake")
            .where("r.\"createdAt\" >= :from", { from: thirtyDaysAgo })
            .andWhere("r.status = :status", { status: RideStatus.COMPLETED })
            .groupBy("DATE(r.\"createdAt\")")
            .orderBy("date", "ASC")
            .getRawMany();

        // Merge daily data
        const dailyMap: Record<string, { date: string; orders: number; rides: number; orderRevenue: number; rideRevenue: number; platformTake: number }> = {};
        for (const d of dailyOrderRevenue) {
            const key = d.date;
            if (!dailyMap[key]) dailyMap[key] = { date: key, orders: 0, rides: 0, orderRevenue: 0, rideRevenue: 0, platformTake: 0 };
            dailyMap[key].orders = Number(d.count);
            dailyMap[key].orderRevenue = Number(d.revenue);
            dailyMap[key].platformTake += Number(d.platformTake);
        }
        for (const d of dailyRideRevenue) {
            const key = d.date;
            if (!dailyMap[key]) dailyMap[key] = { date: key, orders: 0, rides: 0, orderRevenue: 0, rideRevenue: 0, platformTake: 0 };
            dailyMap[key].rides = Number(d.count);
            dailyMap[key].rideRevenue = Number(d.revenue);
            dailyMap[key].platformTake += Number(d.platformTake);
        }
        const dailyBreakdown = Object.values(dailyMap).sort((a, b) => a.date.localeCompare(b.date));

        // ── BY CURRENCY breakdown ──
        const byCurrency: Record<string, { orders: { count: number; gmv: number; platformTake: number }; rides: { count: number; totalFares: number; platformTake: number } }> = {};
        for (const o of orders) {
            const c = o.currency || "GHS";
            if (!byCurrency[c]) byCurrency[c] = { orders: { count: 0, gmv: 0, platformTake: 0 }, rides: { count: 0, totalFares: 0, platformTake: 0 } };
            byCurrency[c].orders.count++;
            byCurrency[c].orders.gmv += Number(o.totalAmount || 0);
            byCurrency[c].orders.platformTake += Number(o.commission || 0) + Number(o.serviceFee || 0) + Number(o.smallOrderFee || 0);
        }
        for (const r of rides) {
            const c = r.currency || "GHS";
            if (!byCurrency[c]) byCurrency[c] = { orders: { count: 0, gmv: 0, platformTake: 0 }, rides: { count: 0, totalFares: 0, platformTake: 0 } };
            byCurrency[c].rides.count++;
            byCurrency[c].rides.totalFares += Number(r.finalFare || 0);
            byCurrency[c].rides.platformTake += Number(r.commission || 0) + Number(r.riderServiceFee || 0);
        }

        return {
            period: { from: fromDate.toISOString(), to: toDate.toISOString() },
            orders: {
                count: orderTotals.count,
                gmv: r(orderTotals.gmv),
                subtotal: r(orderTotals.subtotal),
                commission: r(orderTotals.commission),
                serviceFees: r(orderTotals.serviceFee),
                smallOrderFees: r(orderTotals.smallOrderFee),
                deliveryFees: r(orderTotals.deliveryFee),
                discounts: r(orderTotals.discount),
                merchantEarnings: r(orderTotals.merchantEarnings),
                platformTake: r(orderPlatformTake),
            },
            rides: {
                count: rideTotals.count,
                totalFares: r(rideTotals.totalFares),
                commission: r(rideTotals.commission),
                riderServiceFees: r(rideTotals.riderServiceFee),
                driverPayouts: r(rideTotals.driverPayout),
                surgeRevenue: r(rideTotals.surgeAmount),
                platformTake: r(ridePlatformTake),
            },
            platform: {
                totalGMV: r(orderTotals.gmv + rideTotals.totalFares),
                totalPlatformTake: r(totalPlatformTake),
                orderPlatformTake: r(orderPlatformTake),
                ridePlatformTake: r(ridePlatformTake),
                totalWithdrawn: r(totalWithdrawn),
                pendingWithdrawals: r(pendingWithdrawals),
                availableToWithdraw: r(availableToWithdraw),
            },
            payoutsOwed: {
                toDrivers: r(driverPayoutsOwed),
                toMerchants: r(merchantPayoutsOwed),
            },
            pendingPayoutRequests: pendingPayoutRequests.map(tx => ({
                id: tx.id,
                reference: tx.reference,
                amount: Number(tx.amount),
                userId: tx.wallet?.userId,
                userName: tx.wallet?.user?.phoneNumber || tx.wallet?.user?.email || "Unknown",
                currency: tx.wallet?.currency || "GHS",
                method: tx.metadata?.payoutMethod || "unknown",
                createdAt: tx.createdAt,
            })),
            today: {
                orderRevenue: r(today.orderRevenue),
                orderCommission: r(today.orderCommission),
                rideRevenue: r(today.rideRevenue),
                rideCommission: r(today.rideCommission),
                totalRevenue: r(today.orderRevenue + today.rideRevenue),
                totalPlatformTake: r(today.orderCommission + today.rideCommission),
                orderCount: today.orderCount,
                rideCount: today.rideCount,
            },
            thisMonth: {
                orderRevenue: r(thisMonth.orderRevenue),
                orderCommission: r(thisMonth.orderCommission),
                rideRevenue: r(thisMonth.rideRevenue),
                rideCommission: r(thisMonth.rideCommission),
                totalRevenue: r(thisMonth.orderRevenue + thisMonth.rideRevenue),
                totalPlatformTake: r(thisMonth.orderCommission + thisMonth.rideCommission),
                orderCount: thisMonth.orderCount,
                rideCount: thisMonth.rideCount,
            },
            dailyBreakdown,
            byCurrency,
            withdrawalHistory: withdrawals.map(w => ({
                id: w.id,
                amount: Number(w.amount),
                method: w.withdrawal_method,
                accountDetails: w.account_details,
                status: w.status,
                notes: w.notes,
                periodStart: w.period_start,
                periodEnd: w.period_end,
                createdAt: w.createdAt,
            })),
        };
    }

    async getOrderReport(from: string, to: string) {
        const orders = await this.orderRepo
            .createQueryBuilder("o")
            .where("o.createdAt >= :from", { from })
            .andWhere("o.createdAt <= :to", { to })
            .getMany();

        // Group by status
        const byStatus: Record<string, number> = {};
        const byPaymentMethod: Record<string, number> = {};
        const byDeliveryType: Record<string, number> = {};

        for (const o of orders) {
            byStatus[o.status] = (byStatus[o.status] || 0) + 1;
            byPaymentMethod[o.paymentMethod] = (byPaymentMethod[o.paymentMethod] || 0) + 1;
            byDeliveryType[o.deliveryType] = (byDeliveryType[o.deliveryType] || 0) + 1;
        }

        return {
            period: `${from} to ${to}`,
            totalOrders: orders.length,
            byStatus,
            byPaymentMethod,
            byDeliveryType,
        };
    }

    // ════════════════════════════════════════════════════════════════
    //  SUPPORT ACTIONS
    // ════════════════════════════════════════════════════════════════

    async assignDriverToOrder(orderId: string, driverId: string, adminId: string) {
        const order = await this.orderRepo.findOne({ where: { id: orderId } });
        if (!order) throw new Error("Order not found");

        if (order.deliveryType !== DeliveryType.DELIVERY) {
            throw new Error("Can only assign drivers to delivery orders");
        }

        const driver = await this.userRepo.findOne({ where: { id: driverId } });
        if (!driver) throw new Error("Driver not found");

        const fromStatus = order.status;
        order.driverId = driverId;
        order.status = OrderStatus.DRIVER_ASSIGNED;

        await this.orderRepo.save(order);

        await this.historyRepo.save(
            this.historyRepo.create({
                orderId,
                fromStatus,
                toStatus: OrderStatus.DRIVER_ASSIGNED,
                changedBy: adminId,
                changedByRole: "admin",
                note: `Admin manually assigned driver ${driverId}`,
            })
        );

        // Notify driver
        await this.notificationService.notify(
            driverId,
            NotificationType.ORDER_PLACED,
            "New Delivery Assignment",
            `You have been assigned to deliver order #${order.orderNumber}.`,
            { orderId, orderNumber: order.orderNumber }
        );

        // Notify customer
        await this.notificationService.notify(
            order.customerId,
            NotificationType.ORDER_PICKED_UP,
            "Driver Assigned! 🚗",
            `A driver has been assigned to your order #${order.orderNumber}.`,
            { orderId, orderNumber: order.orderNumber }
        );

        // Notify merchant with the Order ID + driver's name (any merchant request that
        // involves a driver must carry both).
        const driverProfile = await this.driverProfileRepo.findOne({ where: { userId: driverId } });
        const driverName = driverProfile?.fullName || "A driver";
        await this.notificationService.notify(
            order.merchantId,
            NotificationType.ORDER_PICKED_UP,
            "Driver Assigned",
            `${driverName} has been assigned to pick up order #${order.orderNumber}.`,
            { orderId, orderNumber: order.orderNumber, driverName, status: OrderStatus.DRIVER_ASSIGNED }
        );

        log.info("Admin assigned driver to order", { orderId, driverId, adminId });
        return order;
    }

    async reassignDriverToOrder(orderId: string, newDriverId: string, adminId: string) {
        const order = await this.orderRepo.findOne({ where: { id: orderId } });
        if (!order) throw new Error("Order not found");

        if (order.deliveryType !== DeliveryType.DELIVERY) {
            throw new Error("Can only reassign drivers for delivery orders");
        }

        const oldDriverId = order.driverId;
        const driver = await this.userRepo.findOne({ where: { id: newDriverId } });
        if (!driver) throw new Error("New driver not found");

        order.driverId = newDriverId;
        await this.orderRepo.save(order);

        await this.historyRepo.save(
            this.historyRepo.create({
                orderId,
                fromStatus: order.status,
                toStatus: order.status,
                changedBy: adminId,
                changedByRole: "admin",
                note: `Admin reassigned driver from ${oldDriverId || "none"} to ${newDriverId}`,
            })
        );

        // Notify new driver
        await this.notificationService.notify(
            newDriverId,
            NotificationType.ORDER_PLACED,
            "New Delivery Assignment",
            `You have been assigned to deliver order #${order.orderNumber}.`,
            { orderId, orderNumber: order.orderNumber }
        );

        // Notify old driver
        if (oldDriverId) {
            await this.notificationService.notify(
                oldDriverId,
                NotificationType.ORDER_CANCELLED,
                "Delivery Reassigned",
                `Order #${order.orderNumber} has been reassigned to another driver.`,
                { orderId, orderNumber: order.orderNumber }
            );
        }

        log.info("Admin reassigned driver", { orderId, oldDriverId, newDriverId, adminId });
        return order;
    }

    async creditUserWallet(userId: string, amount: number, reason: string, adminId: string) {
        if (amount <= 0) throw new Error("Amount must be positive");

        const user = await this.userRepo.findOne({ where: { id: userId } });
        if (!user) throw new Error("User not found");

        // Ensure wallet exists
        await this.walletService.createWallet(userId, user.country || "GH");

        const tx = await this.walletService.credit(userId, amount, reason, {
            type: "admin_credit",
            adminId,
            reason,
        });

        // Notify user
        await this.notificationService.notify(
            userId,
            NotificationType.WALLET_CREDITED,
            "Wallet Credited 💰",
            `${formatCurrency(amount, tx.wallet?.currency || currencyForCountry(user.country))} has been added to your wallet. ${reason}`,
            { amount, reason }
        );

        log.info("Admin credited user wallet", { userId, amount, reason, adminId });
        return tx;
    }

    async debitUserWallet(userId: string, amount: number, reason: string, adminId: string) {
        if (amount <= 0) throw new Error("Amount must be positive");

        const user = await this.userRepo.findOne({ where: { id: userId } });
        if (!user) throw new Error("User not found");

        const tx = await this.walletService.debit(userId, amount, reason, {
            type: "admin_debit",
            adminId,
            reason,
        });

        // Notify user
        await this.notificationService.notify(
            userId,
            NotificationType.WALLET_DEBITED,
            "Wallet Debited",
            `₵${amount.toFixed(2)} has been deducted from your wallet. Reason: ${reason}`,
            { amount, reason }
        );

        log.info("Admin debited user wallet", { userId, amount, reason, adminId });
        return tx;
    }

    // ════════════════════════════════════════════════════════════════
    //  CAMPAIGNS (PROMOS & BANNERS)
    // ════════════════════════════════════════════════════════════════

    async getPromoCodes() {
        return this.promoRepo.find({ order: { createdAt: "DESC" } });
    }

    async createPromoCode(data: Partial<PromoCode>, adminId: string) {
        const promo = this.promoRepo.create(data);
        if (data.code) promo.code = data.code.toUpperCase();
        
        // Sync new fields to old fields for backward compatibility
        if (data.discountType === "percentage") {
            promo.discountPercent = Number(data.discountValue);
        }
        if (data.expiresAt) {
            promo.expiryDate = data.expiresAt;
        }

        await this.promoRepo.save(promo);
        log.info("Admin created promo code", { code: promo.code, adminId });
        return promo;
    }

    async updatePromoCode(id: string, data: Partial<PromoCode>, adminId: string) {
        // Sync new fields to old fields for backward compatibility
        if (data.discountType === "percentage" && data.discountValue !== undefined) {
            data.discountPercent = Number(data.discountValue);
        }
        if (data.expiresAt !== undefined) {
            data.expiryDate = data.expiresAt;
        }

        await this.promoRepo.update(id, data);
        const updated = await this.promoRepo.findOneBy({ id });
        log.info("Admin updated promo code", { id, adminId });
        return updated;
    }

    async deletePromoCode(id: string, adminId: string) {
        await this.promoRepo.delete(id);
        log.info("Admin deleted promo code", { id, adminId });
    }

    async getBanners() {
        return this.bannerRepo.find({ order: { priority: "DESC", createdAt: "DESC" } });
    }

    async createBanner(data: Partial<Banner>, adminId: string) {
        const banner = this.bannerRepo.create(data);
        await this.bannerRepo.save(banner);
        log.info("Admin created banner", { title: banner.title, adminId });
        return banner;
    }

    async updateBanner(id: string, data: Partial<Banner>, adminId: string) {
        await this.bannerRepo.update(id, data);
        const updated = await this.bannerRepo.findOneBy({ id });
        log.info("Admin updated banner", { id, adminId });
        return updated;
    }

    async deleteBanner(id: string, adminId: string) {
        await this.bannerRepo.delete(id);
        log.info("Admin deleted banner", { id, adminId });
    }

    // ════════════════════════════════════════════════════════════════
    //  COMMUNICATIONS
    // ════════════════════════════════════════════════════════════════

    async getBroadcasts(limit = 50) {
        return this.broadcastRepo.find({
            relations: ["admin"],
            order: { createdAt: "DESC" },
            take: limit
        });
    }

    async broadcastNotification(payload: any, adminId: string) {
        const { title, body, targetGroup = "all", data = {} } = payload;
        
        log.info("Admin broadcasting notification", { targetGroup, title, adminId });
        
        let userQuery = this.userRepo.createQueryBuilder("u");
        
        if (targetGroup !== "all") {
            userQuery.innerJoin("user_roles", "ur", "ur.userId = u.id")
                     .innerJoin("roles", "r", "r.id = ur.roleId");
            
            if (targetGroup === "rider") userQuery.andWhere("r.name = :role", { role: "buyer" });
            if (targetGroup === "driver") userQuery.andWhere("r.name = :role", { role: "driver" });
            if (targetGroup === "merchant") userQuery.andWhere("r.name = :role", { role: "merchant" });
        }

        const users = await userQuery.getMany();
        
        // Save broadcast record
        const broadcast = this.broadcastRepo.create({
            title,
            body,
            targetGroup,
            userCount: users.length,
            adminId
        });
        await this.broadcastRepo.save(broadcast);

        for (const user of users) {
            await this.notificationService.notify(
                user.id,
                NotificationType.GENERAL_ANNOUNCEMENT,
                title,
                body,
                { ...data, broadcastId: broadcast.id, broadcastedBy: adminId }
            );
        }

        log.info("Admin broadcasted notification", { targetGroup, title, userCount: users.length, adminId });
        return { 
            id: broadcast.id,
            userCount: users.length 
        };
    }

    async sendPrivateNotification(userId: string, payload: any, adminId: string) {
        const { title, body, data = {} } = payload;
        
        log.info("Admin sending private notification", { userId, title, adminId });
        
        const user = await this.userRepo.findOneBy({ id: userId });
        if (!user) {
            throw new Error(`User with ID ${userId} not found`);
        }

        const notification = await this.notificationService.notify(
            userId,
            NotificationType.GENERAL_ANNOUNCEMENT,
            title,
            body,
            { ...data, sentBy: adminId, isPrivate: true }
        );

        log.info("Admin sent private notification", { userId, title, adminId });
        return notification;
    }

    // ════════════════════════════════════════════════════════════════
    //  SUPPORT TICKETS
    // ════════════════════════════════════════════════════════════════

    async getSupportTickets(limit = 200) {
        return this.supportTicketRepo.find({
            relations: ["user"],
            order: { created_date: "DESC" },
            take: limit
        });
    }

    /** A user's own tickets (for the in-app "My tickets" list). */
    async getUserSupportTickets(userId: string, limit = 50) {
        return this.supportTicketRepo.find({
            where: { userId },
            order: { created_date: "DESC" },
            take: limit,
        });
    }

    async createSupportTicket(data: { userId: string; subject: string; description: string; category?: string; priority?: SupportTicketPriority }) {
        const ticket = this.supportTicketRepo.create({
            ...data,
            ticket_number: `TKT-${Math.random().toString(36).substring(2, 8).toUpperCase()}`,
        });
        await this.supportTicketRepo.save(ticket);
        log.info("Created support ticket", { ticketId: ticket.id, userId: data.userId });
        return ticket;
    }

    /** Full conversation thread on a ticket, oldest first. */
    async getTicketMessages(ticketId: string) {
        return this.ticketMessageRepo.find({
            where: { ticketId },
            order: { createdAt: "ASC" },
        });
    }

    /**
     * Post a message to a ticket. Support and the user go back and forth until
     * the ticket is CLOSED. A user replying to a resolved ticket reopens it so
     * support can pick the conversation back up.
     */
    async addTicketMessage(ticketId: string, senderId: string, senderRole: "user" | "admin", message: string) {
        const ticket = await this.supportTicketRepo.findOne({ where: { id: ticketId } });
        if (!ticket) throw new Error("Ticket not found");
        if (ticket.status === SupportTicketStatus.CLOSED) {
            throw new Error("Ticket is closed");
        }

        const msg = await this.ticketMessageRepo.save(
            this.ticketMessageRepo.create({ ticketId, senderId, senderRole, message })
        );

        if (senderRole === "admin") {
            // First admin response moves an open ticket into progress.
            if (ticket.status === SupportTicketStatus.OPEN) {
                ticket.status = SupportTicketStatus.IN_PROGRESS;
                await this.supportTicketRepo.save(ticket);
            }
            this.notificationService
                .notify(ticket.userId, NotificationType.SYSTEM, "Support replied 💬",
                    `${ticket.ticket_number}: ${message}`,
                    { ticketId: ticket.id, ticketNumber: ticket.ticket_number, screen: "support" })
                .catch((err) => log.warn("Support reply notification failed", { ticketId, error: (err as Error).message }));
        } else {
            // A user reply reopens a resolved ticket and pings support.
            if (ticket.status === SupportTicketStatus.RESOLVED) {
                ticket.status = SupportTicketStatus.IN_PROGRESS;
                await this.supportTicketRepo.save(ticket);
            }
        }
        return msg;
    }

    async updateSupportTicket(id: string, data: any, adminId: string) {
        const ticket = await this.supportTicketRepo.findOne({ where: { id }, relations: ["user"] });
        if (!ticket) throw new Error("Ticket not found");

        // Handle refund if applicable
        if (data.status === "resolved" && data.refund_amount > 0 && !ticket.refund_amount) {
            await this.walletService.credit(
                ticket.userId,
                data.refund_amount,
                "Support Ticket Refund",
                { ticketId: ticket.id, ticketNumber: ticket.ticket_number }
            );
        }

        Object.assign(ticket, data);
        await this.supportTicketRepo.save(ticket);
        log.info("Admin updated support ticket", { id, status: ticket.status, adminId });

        // Mirror a resolution note into the CONVERSATION thread so the customer
        // sees it in the chat (not just as a hidden field), and can reply to it
        // while the ticket is still resolved (not yet closed).
        if (typeof data.resolution === "string" && data.resolution.trim()) {
            await this.ticketMessageRepo.save(
                this.ticketMessageRepo.create({
                    ticketId: ticket.id, senderId: adminId, senderRole: "admin",
                    message: data.resolution.trim(),
                })
            );
        }

        // Tell the user support responded (push + in-app), so replies are never invisible.
        if (data.status || data.resolution) {
            const title = ticket.status === "resolved" ? "Support ticket resolved ✅" : "Support update 💬";
            const body = data.resolution
                ? `${ticket.ticket_number}: ${data.resolution}`
                : `${ticket.ticket_number} is now ${String(ticket.status || "updated").replace("_", " ")}.`;
            this.notificationService
                .notify(ticket.userId, NotificationType.SYSTEM, title, body, { ticketId: ticket.id, ticketNumber: ticket.ticket_number, screen: "support" })
                .catch((err) => log.warn("Support reply notification failed", { id, error: (err as Error).message }));
        }
        return ticket;
    }

    // ════════════════════════════════════════════════════════════════
    //  FINANCIAL REPORTS & EXPORT
    // ════════════════════════════════════════════════════════════════

    async exportOrdersToCSV(filters: any) {
        const query = this.orderRepo.createQueryBuilder("o")
            .leftJoinAndSelect("o.merchant", "m")
            .leftJoinAndSelect("m.merchantProfile", "mp")
            .leftJoinAndSelect("o.customer", "c")
            .leftJoinAndSelect("c.buyerProfile", "bp")
            .orderBy("o.createdAt", "DESC");

        if (filters.startDate) query.andWhere("o.createdAt >= :startDate", { startDate: filters.startDate });
        if (filters.endDate) query.andWhere("o.createdAt <= :endDate", { endDate: filters.endDate });

        const orders = await query.getMany();
        
        // Generate CSV header
        let csv = "Order Number,Date,Customer,Merchant,Amount,Payment Status,Order Status,Delivery Type\n";
        
        // Generate CSV rows
        for (const o of orders) {
            const customerName = (o.customer as any)?.buyerProfile?.fullName || "N/A";
            const merchantName = (o.merchant as any)?.merchantProfile?.businessName || "N/A";
            csv += `${o.orderNumber},${o.createdAt.toISOString()},${customerName},${merchantName},${o.totalAmount},${o.paymentStatus},${o.status},${o.deliveryType}\n`;
        }
        
        return csv;
    }

    // ════════════════════════════════════════════════════════════════
    //  GLOBAL SETTINGS
    // ════════════════════════════════════════════════════════════════

    async getPlatformSettings() {
        let settings = await this.settingsRepo.find();
        if (settings.length === 0) {
            const defaultSetting = this.settingsRepo.create({
                country: "GH",
                currency: "GHS",
                minimumOrderValue: 0,
                deliveryBaseFee: 10,
                deliveryPerKmFee: 2,
                isGlobalSurgeActive: false,
                globalSurgeMultiplier: 1.0,
                isActive: true
            });
            await this.settingsRepo.save(defaultSetting);
            settings = [defaultSetting];
        }
        return settings;
    }

    async updatePlatformSetting(id: string, data: any, adminId: string) {
        const setting = await this.settingsRepo.findOneBy({ id });
        if (!setting) throw new Error("Setting not found");

        Object.assign(setting, data);
        await this.settingsRepo.save(setting);
        log.info("Admin updated platform setting", { id, adminId });
        return setting;
    }

    // ════════════════════════════════════════════════════════════════
    //  REFERRALS
    // ════════════════════════════════════════════════════════════════

    async getReferralStats() {
        const totalReferrals = await this.referralLinkRepo.count();
        const completedReferrals = await this.referralLinkRepo.count({ where: { status: ReferralStatus.COMPLETED } });
        const totalRewardsIssued = await this.referralLinkRepo.createQueryBuilder("rl")
            .where("rl.status = :status", { status: ReferralStatus.COMPLETED })
            .select("SUM(rl.rewardAmount)", "total")
            .getRawOne();

        const byProgram = await this.referralLinkRepo.createQueryBuilder("rl")
            .select("rl.program", "program")
            .addSelect("COUNT(*)::int", "total")
            .addSelect("SUM(CASE WHEN rl.status = 'completed' THEN 1 ELSE 0 END)::int", "completed")
            .addSelect("COALESCE(SUM(CASE WHEN rl.status = 'completed' THEN rl.rewardAmount ELSE 0 END), 0)", "rewards")
            .groupBy("rl.program")
            .getRawMany();

        return {
            totalReferrals,
            completedReferrals,
            pendingReferrals: totalReferrals - completedReferrals,
            totalRewardsIssued: parseFloat(totalRewardsIssued?.total || "0"),
            // Customer and partner referrals cost very different amounts, so they
            // are reported apart rather than as one blended number.
            byProgram: byProgram.map(r => ({
                program: r.program,
                total: Number(r.total || 0),
                completed: Number(r.completed || 0),
                rewards: parseFloat(r.rewards || "0"),
            })),
        };
    }

    async getReferrals(limit = 100) {
        return this.referralLinkRepo.find({
            relations: ["referralCode", "referralCode.user"],
            order: { createdAt: "DESC" },
            take: limit
        });
    }

    async getReferralCodeForUser(userId: string) {
        let referralCode = await this.referralCodeRepo.findOne({ where: { userId } });
        
        if (!referralCode) {
            // Check if user exists first
            const user = await this.userRepo.findOneBy({ id: userId });
            if (!user) throw new Error("User not found");

            // Generate a simple referral code
            const prefix = user.phoneNumber ? user.phoneNumber.slice(-4) : Math.random().toString(36).substring(2, 6).toUpperCase();
            const code = `VELO-${prefix}-${Math.random().toString(36).substring(2, 5).toUpperCase()}`;
            
            referralCode = this.referralCodeRepo.create({
                userId,
                code
            });
            await this.referralCodeRepo.save(referralCode);
        }
        
        return referralCode;
    }

    async updateReferralStatus(id: string, status: ReferralStatus, adminId: string) {
        const link = await this.referralLinkRepo.findOne({ 
            where: { id },
            relations: ["referralCode"] 
        });
        
        if (!link) throw new Error("Referral link not found");

        const previousStatus = link.status;
        link.status = status;
        
        if (status === ReferralStatus.COMPLETED && previousStatus !== ReferralStatus.COMPLETED) {
            link.completedAt = new Date();
            
            // Credit the referrer
            const settings = await this.settingsRepo.findOne({ 
                where: { country: link.referralCode.user?.country || "GH" } 
            });
            const reward = settings?.referralRewardAmount || 5.00;
            
            link.rewardAmount = reward;
            
            await this.walletService.credit(
                link.referrerId,
                reward,
                "Referral Reward 🎁",
                { referralLinkId: link.id, referredId: link.referredId }
            );
            
            // Notify referrer
            await this.notificationService.notify(
                link.referrerId,
                NotificationType.WALLET_CREDITED,
                "Referral Success! 🎁",
                `Your friend joined Velo! We've credited your wallet with ₵${reward.toFixed(2)}.`,
                { referralLinkId: link.id }
            );
        }

        await this.referralLinkRepo.save(link);
        log.info("Admin updated referral status", { id, previousStatus, newStatus: status, adminId });
        return link;
    }

    async getLeaderboard(type: 'riders' | 'customers' | 'drivers' | 'merchants' | 'services', country: string, limit: number = 20) {
        if (country !== 'ALL') {
            const settings = await this.settingsRepo.findOne({ where: { country } });
            limit = settings?.leaderboardLimit || 10;
        }

        if (type === 'riders') {
            const query = this.rideRepo
                .createQueryBuilder("ride")
                .select("ride.customerId", "userId")
                .addSelect("COUNT(ride.id)", "count")
                .innerJoin("ride.customer", "user")
                .leftJoin("user.buyerProfile", "profile")
                .addSelect("profile.fullName", "name")
                .addSelect("user.email", "email")
                .where("ride.status = :status", { status: RideStatus.COMPLETED })
                .groupBy("ride.customerId")
                .addGroupBy("profile.fullName")
                .addGroupBy("user.email")
                .orderBy("count", "DESC")
                .limit(limit);

            if (country !== 'ALL') {
                query.andWhere("user.country = :country", { country });
            }

            const results = await query.getRawMany();
            return results.map((r, i) => ({
                rank: i + 1,
                userId: r.userId,
                name: r.name || r.email || "Unknown Rider",
                count: parseInt(r.count),
                country: country === 'ALL' ? 'Global' : country
            }));
        } else if (type === 'customers') {
            const query = this.orderRepo
                .createQueryBuilder("order")
                .select("order.customerId", "userId")
                .addSelect("COUNT(order.id)", "count")
                .innerJoin("order.customer", "user")
                .leftJoin("user.buyerProfile", "profile")
                .addSelect("profile.fullName", "name")
                .addSelect("user.email", "email")
                .where("order.status = :status", { status: OrderStatus.COMPLETED })
                .groupBy("order.customerId")
                .addGroupBy("profile.fullName")
                .addGroupBy("user.email")
                .orderBy("count", "DESC")
                .limit(limit);

            if (country !== 'ALL') {
                query.andWhere("user.country = :country", { country });
            }

            const results = await query.getRawMany();
            return results.map((r, i) => ({
                rank: i + 1,
                userId: r.userId,
                name: r.name || r.email || "Unknown Customer",
                count: parseInt(r.count),
                country: country === 'ALL' ? 'Global' : country
            }));
        } else if (type === 'drivers') {
            const query = this.rideRepo
                .createQueryBuilder("ride")
                .select("ride.driverId", "userId")
                .addSelect("COUNT(ride.id)", "count")
                .innerJoin("ride.driver", "user")
                .leftJoin("user.merchantProfile", "profile")
                .addSelect("user.phoneNumber", "name")
                .addSelect("user.email", "email")
                .where("ride.status = :status", { status: RideStatus.COMPLETED })
                .andWhere("ride.driverId IS NOT NULL")
                .groupBy("ride.driverId")
                .addGroupBy("user.phoneNumber")
                .addGroupBy("user.email")
                .orderBy("count", "DESC")
                .limit(limit);

            if (country !== 'ALL') {
                query.andWhere("user.country = :country", { country });
            }

            const results = await query.getRawMany();
            return results.map((r, i) => ({
                rank: i + 1,
                userId: r.userId,
                name: r.name || r.email || "Unknown Driver",
                count: parseInt(r.count),
                country: country === 'ALL' ? 'Global' : country
            }));
        } else if (type === 'merchants') { // merchants
            const query = this.orderRepo
                .createQueryBuilder("order")
                .select("order.merchantId", "userId")
                .addSelect("COUNT(order.id)", "count")
                .addSelect("SUM(order.totalAmount)", "revenue")
                .innerJoin("order.merchant", "user")
                .leftJoin("user.merchantProfile", "profile")
                .addSelect("profile.businessName", "name")
                .where("order.status = :status", { status: OrderStatus.COMPLETED })
                .groupBy("order.merchantId")
                .addGroupBy("profile.businessName")
                .orderBy("count", "DESC")
                .limit(limit);

            if (country !== 'ALL') {
                query.andWhere("user.country = :country", { country });
            }

            const results = await query.getRawMany();
            return results.map((r, i) => ({
                rank: i + 1,
                userId: r.userId,
                name: r.name || "Unknown Merchant",
                count: parseInt(r.count),
                revenue: parseFloat(r.revenue || 0),
                country: country === 'ALL' ? 'Global' : country
            }));
        } else if (type === 'services') {
            const query = this.serviceBookingRepo
                .createQueryBuilder("booking")
                .select("booking.merchantId", "userId")
                .addSelect("COUNT(booking.id)", "count")
                .addSelect("SUM(booking.price)", "revenue")
                .innerJoin("booking.merchant", "user")
                .leftJoin("user.merchantProfile", "profile")
                .addSelect("profile.businessName", "name")
                .where("booking.status = :status", { status: ServiceBookingStatus.COMPLETED })
                .groupBy("booking.merchantId")
                .addGroupBy("profile.businessName")
                .orderBy("count", "DESC")
                .limit(limit);

            if (country !== 'ALL') {
                query.andWhere("user.country = :country", { country });
            }

            const results = await query.getRawMany();
            return results.map((r, i) => ({
                rank: i + 1,
                userId: r.userId,
                name: r.name || "Unknown Service Provider",
                count: parseInt(r.count),
                revenue: parseFloat(r.revenue || 0),
                country: country === 'ALL' ? 'Global' : country
            }));
        }
        return [];
    }

    async getStaff() {
        const adminRoles = [
            RoleType.ADMIN,
            RoleType.SUPER_ADMIN,
            RoleType.COUNTRY_MANAGER,
            RoleType.CITY_OPERATOR,
            RoleType.SUPPORT_AGENT,
            RoleType.FINANCE_VIEWER
        ];

        const users = await this.userRepo.createQueryBuilder("u")
            .innerJoinAndSelect("u.userRoles", "ur")
            .innerJoinAndSelect("ur.role", "r")
            .where("r.name IN (:...adminRoles)", { adminRoles })
            .orderBy("u.createdAt", "DESC")
            .getMany();

        return users.map(u => ({
            id: u.id,
            email: u.email,
            phone: u.phoneNumber,
            status: u.status,
            roles: u.userRoles.map(ur => ({
                name: ur.role.name,
                allowedCountries: ur.allowedCountries,
                allowedCities: ur.allowedCities
            })),
            full_name: (u.email && u.email.includes('@')) ? u.email.split('@')[0] : 'Velo Admin',
            created_date: u.createdAt,
            last_active: u.lastLoginAt
        }));
    }

    /** Admin edit of a user's phone number and/or country. Phone is normalized to E.164
     *  and checked for uniqueness; country is a 2-letter ISO code. */
    async updateUser(userId: string, input: { phoneNumber?: string; country?: string }) {
        const user = await this.userRepo.findOne({ where: { id: userId } });
        if (!user) throw new Error("No user exists with that id"); // distinct from the auth middleware's "User not found"

        if (input.phoneNumber !== undefined) {
            const raw = String(input.phoneNumber || "").trim();
            if (!raw) throw new Error("Phone number cannot be empty");
            // Use the target/existing country as the region hint so a local-format number (e.g. "0248...") parses.
            const region = String(input.country || user.country || "").trim().toUpperCase() || undefined;
            const v = validatePhoneNumber(raw, region);
            if (!v.valid || !v.formatted) throw new Error("Invalid phone number format");
            const clash = await this.userRepo.findOne({ where: { phoneNumber: v.formatted } });
            if (clash && clash.id !== userId) throw new Error("That phone number is already in use by another account");
            user.phoneNumber = v.formatted;
        }
        if (input.country !== undefined) {
            const c = String(input.country || "").trim().toUpperCase();
            if (c && c.length !== 2) throw new Error("Country must be a 2-letter ISO code (e.g. GH)");
            if (c) user.country = c;
        }

        await this.userRepo.save(user);
        return { id: user.id, phoneNumber: user.phoneNumber, country: user.country, email: user.email, status: user.status };
    }

    async updateUserRoles(userId: string, targetRoles: RoleType[], adminId: string) {
        const user = await this.userRepo.findOne({
            where: { id: userId },
            relations: ["userRoles", "userRoles.role"]
        });

        if (!user) throw new Error("User not found");

        await AppDataSource.transaction(async manager => {
            const currentRoles = await manager.find(UserRole, {
                where: { userId },
                relations: ["role"]
            });

            const currentRoleNames = currentRoles.map(ur => ur.role.name);

            const rolesToAdd = targetRoles.filter(r => !currentRoleNames.includes(r));
            const rolesToRemove = currentRoles.filter(ur => !targetRoles.includes(ur.role.name as RoleType));

            for (const roleName of rolesToAdd) {
                let role = await manager.findOne(Role, { where: { name: roleName } });
                if (!role) {
                    role = manager.create(Role, { name: roleName, description: `${roleName} role` });
                    await manager.save(role);
                }
                const newUserRole = manager.create(UserRole, {
                    userId,
                    roleId: role.id,
                    status: RoleStatus.APPROVED
                });
                await manager.save(newUserRole);
            }

            if (rolesToRemove.length > 0) {
                await manager.remove(rolesToRemove);
            }

            const updatedUser = await manager.findOne(User, { where: { id: userId } });
            if (updatedUser && updatedUser.activeRole && !targetRoles.includes(updatedUser.activeRole as RoleType)) {
                updatedUser.activeRole = targetRoles.length > 0 ? targetRoles[0] : RoleType.BUYER;
                await manager.save(updatedUser);
            }
        });

        log.info("Admin updated user roles", { userId, targetRoles, adminId });
        return { success: true, roles: targetRoles };
    }

    async createStaffMember(data: {
        email?: string;
        phoneNumber?: string;
        password?: string;
        role: RoleType;
        allowedCountries?: string[];
        allowedCities?: string[];
    }) {
        let userId: string;

        // 1. Create User in Supabase Auth if password provided
        if (data.email && data.password) {
            const { data: authData, error: authError } = await supabaseAdmin.auth.admin.createUser({
                email: data.email,
                password: data.password,
                phone: data.phoneNumber,
                email_confirm: true,
                phone_confirm: true
            });

            if (authError) {
                log.error("Failed to create staff user in Supabase", { error: authError.message });
                throw new Error(authError.message);
            }
            userId = authData.user.id;
        } else {
            // Fallback to random UUID if no Supabase creation (e.g. for testing or phone-only)
            userId = uuidv4();
        }

        // 2. Create/Sync User in local DB
        let user = await this.userRepo.findOneBy({ id: userId });
        if (!user) {
            user = this.userRepo.create({
                id: userId,
                email: data.email || null,
                phoneNumber: data.phoneNumber || null,
                status: UserStatus.ACTIVE,
            });
            await this.userRepo.save(user);
        }

        // 3. Assign Role
        const role = await this.roleRepo.findOneBy({ name: data.role });
        if (!role) {
            throw new Error(`Role ${data.role} not found`);
        }

        const userRole = this.userRoleRepo.create({
            userId: user.id,
            roleId: role.id,
            status: RoleStatus.APPROVED,
            allowedCountries: data.allowedCountries || [],
            allowedCities: data.allowedCities || []
        });
        await this.userRoleRepo.save(userRole);

        log.info("Staff member created directly", { userId: user.id, role: data.role });
        return this.getStaff(); // Return updated list
    }

    async updateStaffMember(id: string, data: {
        role?: RoleType;
        allowedCountries?: string[];
        allowedCities?: string[];
        phoneNumber?: string;
    }) {
        const user = await this.userRepo.findOneBy({ id });
        if (!user) throw new Error("Staff member not found");

        if (data.phoneNumber) {
            user.phoneNumber = data.phoneNumber;
            await this.userRepo.save(user);
        }

        if (data.role) {
            const role = await this.roleRepo.findOneBy({ name: data.role });
            if (!role) throw new Error(`Role ${data.role} not found`);

            // Find existing role of same type or just update all?
            // Usually staff have one main role here.
            let userRole = await this.userRoleRepo.findOne({
                where: { userId: id }
            });

            if (userRole) {
                userRole.roleId = role.id;
                userRole.allowedCountries = data.allowedCountries || userRole.allowedCountries;
                userRole.allowedCities = data.allowedCities || userRole.allowedCities;
                await this.userRoleRepo.save(userRole);
            } else {
                userRole = this.userRoleRepo.create({
                    userId: id,
                    roleId: role.id,
                    status: RoleStatus.APPROVED,
                    allowedCountries: data.allowedCountries || [],
                    allowedCities: data.allowedCities || []
                });
                await this.userRoleRepo.save(userRole);
            }
        }

        log.info("Staff member updated", { userId: id });
        return this.getStaff();
    }

    async getMerchantCategories() {
        return this.categoryRepo.find({
            order: { name: "ASC" }
        });
    }

    async createMerchantCategory(data: { name: string; slug?: string; icon?: string }) {
        const slug = data.slug || data.name.toLowerCase().replace(/ /g, "-");
        const category = this.categoryRepo.create({
            ...data,
            slug
        });
        await this.categoryRepo.save(category);
        return category;
    }

    async updateMerchantCategory(id: string, data: Partial<MerchantCategory>) {
        await this.categoryRepo.update(id, data);
        return this.categoryRepo.findOneBy({ id });
    }

    async deleteMerchantCategory(id: string) {
        await this.categoryRepo.delete(id);
        return true;
    }

    async getProductCategories(type?: string) {
        const where: any = {};
        if (type) where.type = type;
        
        return this.productCategoryRepo.find({
            where,
            order: { name: "ASC" }
        });
    }

    async createProductCategory(data: { name: string; slug?: string; icon?: string; type?: string }) {
        const slug = data.slug || data.name.toLowerCase().replace(/ /g, "-");
        const category = this.productCategoryRepo.create({
            ...data,
            slug
        });
        await this.productCategoryRepo.save(category);
        return category;
    }

    async updateProductCategory(id: string, data: Partial<ProductCategory>) {
        await this.productCategoryRepo.update(id, data);
        return this.productCategoryRepo.findOneBy({ id });
    }

    async deleteProductCategory(id: string) {
        await this.productCategoryRepo.delete(id);
        return true;
    }

    // ════════════════════════════════════════════════════════════════
    //  ZONES & SURGE
    // ════════════════════════════════════════════════════════════════

    async getZones() {
        return this.zoneRepo.find({
            order: { name: "ASC" }
        });
    }

    async updateZone(id: string, data: Partial<Zone>) {
        const zone = await this.zoneRepo.findOneBy({ id });
        if (!zone) throw new Error("Zone not found");
        
        Object.assign(zone, data);
        await this.zoneRepo.save(zone);
        return zone;
    }

    async updateGlobalSurge(data: { isActive: boolean; multiplier: number }, adminId: string) {
        let settings = await this.settingsRepo.find();
        
        if (settings.length === 0) {
            const defaultSetting = this.settingsRepo.create({
                country: "GH",
                currency: "GHS",
                minimumOrderValue: 0,
                deliveryBaseFee: 10,
                deliveryPerKmFee: 2,
                isGlobalSurgeActive: data.isActive,
                globalSurgeMultiplier: data.multiplier,
                isActive: true
            });
            await this.settingsRepo.save(defaultSetting);
            settings = [defaultSetting];
        } else {
            for (const setting of settings) {
                setting.isGlobalSurgeActive = data.isActive;
                setting.globalSurgeMultiplier = data.multiplier;
                await this.settingsRepo.save(setting);
            }
        }

        log.info("Global surge updated", { ...data, adminId });
        return { success: true, ...data };
    }

    // ════════════════════════════════════════════════════════════════
    //  VEHICLE PRICING
    // ════════════════════════════════════════════════════════════════

    async getVehiclePricing(country?: string) {
        const where: any = {};
        if (country) where.country = country;
        return this.vehiclePricingRepo.find({ where, order: { country: "ASC", vehicleType: "ASC" } });
    }

    async updateVehiclePricing(
        id: string,
        data: Partial<{
            basePrice: number;
            pricePerKm: number;
            pricePerMin: number;
            minimumFare: number;
            bookingFee: number;
            bookingFeePercent: number;
            roadLevy: number;
            maxPassengers: number;
            isActive: boolean;
        }>,
        adminId: string
    ) {
        const pricing = await this.vehiclePricingRepo.findOneBy({ id });
        if (!pricing) throw new Error("Vehicle pricing not found");

        Object.assign(pricing, data);
        await this.vehiclePricingRepo.save(pricing);
        log.info("Admin updated vehicle pricing", { id, vehicleType: pricing.vehicleType, country: pricing.country, adminId });
        return pricing;
    }
}
