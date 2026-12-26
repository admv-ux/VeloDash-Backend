import crypto from "crypto";
import { AppDataSource } from "../../db/data-source";
import { User, UserStatus } from "../../models/user";
import { BuyerProfile } from "../../models/buyer-profile";
import { Product } from "../../models/product";
import { MerchantProfile, FulfillmentType } from "../../models/merchant-profile";
import { Order, OrderStatus, DeliveryType, OrderPaymentMethod, SubstitutionPreference } from "../../models/order";
import { CartService } from "../cart-service";
import { OrderService } from "../order-service";
import { conciergeService } from "../concierge-service";
import { launchAreaForZip, normaliseZip } from "../../config/concierge-chains";
import { createServiceLogger } from "../../utils/logger";

const log = createServiceLogger("SameDayOrderService");

/**
 * Ordering Same Day from the website instead of the app.
 *
 * Until now shopvelodash.com could only tell a shopper that Same Day exists
 * and then send them to an app store, which is a wall in the middle of a
 * working checkout. Everything below exists so a browser can do what the app
 * does, and nothing below reimplements what the app does:
 *
 *   - prices, fees, stock, the two hour window rules, the hot-food hold, the
 *     large-first-order hold and the substitution question all come from
 *     OrderService.checkout, the same call the app makes. A second pricing
 *     path is a second set of numbers, and one of them would be wrong.
 *   - the money goes through Stripe hosted Checkout in the order's own
 *     currency, which is the rail this website already charges on. The app's
 *     card flow converts into the gateway's settlement currency, which is
 *     the wrong thing to show somebody buying groceries in Florida.
 *
 * The order that comes out is an ordinary concierge order and lands in the
 * same desk queue as one placed in the app.
 */

export class SameDayError extends Error {
    constructor(message: string, public statusCode = 400) {
        super(message);
        this.name = "SameDayError";
    }
}

export interface SameDayLine {
    productId: string;
    quantity: number;
}

export interface SameDayCheckoutInput {
    storeId: string;
    lines: SameDayLine[];
    contact: { name: string; email: string; phone: string };
    deliveryAddress: string;
    deliveryLat: number;
    deliveryLng: number;
    deliveryNote?: string;
    windowStart: string;
    windowEnd: string;
    substitutionPreference?: string;
    substitutionNote?: string;
}

/** How many items one web basket may hold. A trolley, not a wholesale run. */
const MAX_LINES = 40;
const MAX_QUANTITY = 20;

export class SameDayOrderService {
    private userRepo = AppDataSource.getRepository(User);
    private buyerProfileRepo = AppDataSource.getRepository(BuyerProfile);
    private productRepo = AppDataSource.getRepository(Product);
    private merchantProfileRepo = AppDataSource.getRepository(MerchantProfile);
    private orderRepo = AppDataSource.getRepository(Order);
    private cartService = new CartService();
    private orderService = new OrderService();

    private get shopBaseUrl(): string {
        return (process.env.SHOP_BASE_URL || "https://shopvelodash.com").replace(/\/+$/, "");
    }

    /**
     * The shops a zip can order from, with the id needed to open one.
     *
     * publicStoresInZip deliberately withholds the id, because the coverage
     * answer on the marketing page has no use for it. Ordering does.
     */
    async stores(rawZip: string): Promise<Array<{
        id: string;
        name: string;
        tier: string | null;
        logoUrl: string | null;
        itemCount: number;
    }>> {
        const zip = normaliseZip(rawZip);
        if (!zip) return [];
        const areas = await conciergeService.serviceAreas();
        if (!launchAreaForZip(zip, areas)) return [];

        const profiles = await this.merchantProfileRepo.find({
            where: { fulfillmentType: FulfillmentType.CONCIERGE_PICKUP, storeZipCode: zip },
            order: { businessName: "ASC" },
        });
        const logos = await conciergeService.chainLogoMap();
        const now = new Date();

        const out = [];
        for (const p of profiles) {
            if (!p.conciergeChainSlug) continue;
            const until = p.conciergePausedUntil ? new Date(p.conciergePausedUntil) : null;
            if (until && until > now) continue;
            // A storefront with an empty shelf is a door that opens onto
            // nothing. It is not offered, which is the same rule the
            // coverage answer uses.
            const itemCount = await this.productRepo.count({
                where: { merchantId: p.userId, isActive: true },
            });
            if (itemCount === 0) continue;
            out.push({
                id: p.userId,
                name: p.businessName,
                tier: p.conciergeTier ?? null,
                logoUrl: p.logoUrl || logos[p.conciergeChainSlug] || null,
                itemCount,
            });
        }
        return out;
    }

    /** One storefront's shelf, as a shopper sees it. */
    async shelf(storeId: string, opts: { search?: string; limit?: number; offset?: number } = {}) {
        const store = await this.requireStore(storeId);
        const limit = Math.min(Math.max(Number(opts.limit) || 60, 1), 120);
        const offset = Math.max(Number(opts.offset) || 0, 0);

        const qb = this.productRepo
            .createQueryBuilder("p")
            .where("p.merchantId = :merchantId", { merchantId: storeId })
            .andWhere("p.isActive = true");
        if (opts.search?.trim()) {
            qb.andWhere("LOWER(p.name) LIKE :needle", {
                needle: `%${opts.search.trim().toLowerCase()}%`,
            });
        }
        const [rows, total] = await qb
            .orderBy("p.category", "ASC")
            .addOrderBy("p.name", "ASC")
            .skip(offset)
            .take(limit)
            .getManyAndCount();

        return {
            store: {
                id: store.userId,
                name: store.businessName,
                tier: store.conciergeTier ?? null,
                zip: store.storeZipCode,
                // The storefront's own sign, falling back to its chain's.
                // Same resolution the shop list uses, because the shelf page
                // had the store's name and no picture of any kind until the
                // first product with a photo loaded underneath it.
                logoUrl:
                    store.logoUrl
                    || (store.conciergeChainSlug
                        ? (await conciergeService.chainLogoMap())[store.conciergeChainSlug] ?? null
                        : null),
                // Told here rather than discovered at the till. The app's
                // checkout refuses a basket under this, and a shopper who
                // only finds that out after filling in an address and a
                // phone number has been wasted.
                minimumOrder: await this.minimumOrder(),
            },
            products: rows.map((p) => ({
                id: p.id,
                name: p.name,
                price: Number(p.price),
                currency: p.currency || "USD",
                image: p.images?.[0] || null,
                category: p.category || null,
                inStock: p.stockQuantity === null || Number(p.stockQuantity) > 0,
            })),
            total,
        };
    }

    /** The two hour slots this store can still serve today. */
    async windows(storeId: string) {
        await this.requireStore(storeId);
        const windows = await conciergeService.windowsForStore(storeId);
        return windows.map((w) => ({
            start: w.start.toISOString(),
            end: w.end.toISOString(),
            label: w.label,
        }));
    }

    /**
     * Place the order and hand back a page to pay on.
     *
     * The basket is loaded into a cart and handed to the same checkout the
     * app calls, so every rule that applies in the app applies here: stock,
     * the minimum order, the window still being bookable, hot food, a basket
     * too big for a car, and the hold on a large first order.
     */
    async checkout(input: SameDayCheckoutInput): Promise<{
        orderId: string;
        orderNumber: string;
        checkoutUrl: string;
        totalAmount: number;
        currency: string;
    }> {
        const store = await this.requireStore(input.storeId);

        // The zip has to be one we actually work, checked here rather than
        // trusted from the page that listed the store.
        const areas = await conciergeService.serviceAreas();
        if (!store.storeZipCode || !launchAreaForZip(store.storeZipCode, areas)) {
            throw new SameDayError("This shop is not taking Same Day orders right now.");
        }

        const lines = this.cleanLines(input.lines);
        const contact = this.cleanContact(input.contact);

        const address = String(input.deliveryAddress || "").trim();
        const lat = Number(input.deliveryLat);
        const lng = Number(input.deliveryLng);
        if (!address) throw new SameDayError("Where should the driver bring it?");
        if (!Number.isFinite(lat) || !Number.isFinite(lng) || (lat === 0 && lng === 0)) {
            // A typed address with no coordinates cannot be dispatched to, so
            // it is refused here rather than becoming a job no driver can
            // navigate. The page picks a suggestion to get these.
            throw new SameDayError("Pick your address from the suggestions so the driver can find it.");
        }

        const windowStart = new Date(input.windowStart);
        const windowEnd = new Date(input.windowEnd);
        if (Number.isNaN(windowStart.getTime()) || Number.isNaN(windowEnd.getTime())) {
            throw new SameDayError("Choose a delivery window.");
        }

        const substitution = this.cleanSubstitution(input.substitutionPreference);

        const customerId = await this.resolveCustomer(contact);

        // One basket at a time. Anything left in this guest's cart from an
        // abandoned attempt would otherwise be bought and charged for.
        await this.emptyCart(customerId);
        for (const line of lines) {
            try {
                await this.cartService.addItem(customerId, {
                    productId: line.productId,
                    quantity: line.quantity,
                } as any);
            } catch (e) {
                throw new SameDayError(readableReason(e));
            }
        }

        const cart = await this.cartService.getCartForCheckout(customerId);
        if (!cart || !cart.items?.length) {
            throw new SameDayError("Your basket is empty.");
        }
        // Everything has to come from the one shop being ordered from: the
        // cart would happily hold another merchant's item and the whole
        // order would then be bought from the wrong counter.
        if (cart.merchantId !== store.userId) {
            await this.emptyCart(customerId);
            throw new SameDayError("Those items are not all from this shop.");
        }

        let result;
        try {
            result = await this.orderService.checkout(customerId, {
                deliveryType: DeliveryType.DELIVERY,
                paymentMethod: OrderPaymentMethod.CARD,
                deliveryAddress: address,
                deliveryLat: lat,
                deliveryLng: lng,
                phoneNumber: contact.phone,
                customerNote: input.deliveryNote?.trim() || undefined,
                deliveryWindowStart: windowStart.toISOString(),
                deliveryWindowEnd: windowEnd.toISOString(),
                substitutionPreference: substitution,
                substitutionNote: input.substitutionNote?.trim() || undefined,
                hostedCheckout: {
                    // Stripe fills in {CHECKOUT_SESSION_ID} itself. The order
                    // id cannot go here: the session is opened from inside
                    // checkout, before the order row exists. The session id
                    // is already stored on the payment, so the page that
                    // Stripe returns to looks the order up by it.
                    successUrl: `${this.shopBaseUrl}/same-day/order?session={CHECKOUT_SESSION_ID}`,
                    cancelUrl: `${this.shopBaseUrl}/same-day?cancelled=1`,
                    description: `Same Day from ${store.businessName}`,
                },
            });
        } catch (e) {
            // checkout rolls its own order back on failure, so the only thing
            // left behind is the cart.
            await this.emptyCart(customerId);
            throw new SameDayError(readableReason(e));
        }

        const url = result.payment?.authorizationUrl;
        if (!url) {
            throw new SameDayError("Could not open a payment page. Please try again.", 502);
        }

        log.info("Same Day web order created", {
            orderId: result.order.id,
            storeId: store.userId,
            lines: lines.length,
        });

        return {
            orderId: result.order.id,
            orderNumber: result.order.orderNumber,
            checkoutUrl: url,
            totalAmount: Number(result.order.totalAmount),
            currency: result.order.currency,
        };
    }

    /**
     * What a shopper may see about their own order, by its id.
     *
     * The id is a uuid handed back only to whoever placed it, which is the
     * same key the catalogue's order page already turns on. It carries no
     * other customer's data and nothing about the desk: not the store
     * confirmation number, not which login it was bought on, not the staff
     * note.
     */
    async publicOrder(orderId: string): Promise<{
        orderNumber: string;
        status: string;
        statusLabel: string;
        paid: boolean;
        totalAmount: number;
        currency: string;
        itemCount: number;
        storeName: string | null;
        windowStart: string | null;
        windowEnd: string | null;
        deliveryAddress: string | null;
        deliveryCode: string | null;
        placedAt: string;
    } | null> {
        const order = await this.orderRepo.findOne({
            where: { id: orderId },
            relations: { merchant: { merchantProfile: true } },
        });
        if (!order || !order.storeZipCode) return null;
        return {
            orderNumber: order.orderNumber,
            status: order.status,
            statusLabel: PUBLIC_STATUS[order.status] || "In progress",
            paid: order.status !== OrderStatus.AWAITING_PAYMENT,
            totalAmount: Number(order.totalAmount),
            currency: order.currency,
            itemCount: order.items?.length || 0,
            storeName: order.merchant?.merchantProfile?.businessName ?? null,
            windowStart: order.deliveryWindowStart?.toISOString() ?? null,
            windowEnd: order.deliveryWindowEnd?.toISOString() ?? null,
            deliveryAddress: order.deliveryAddress,
            // The PIN the driver asks for at the door. The app receives it as
            // a push notification; somebody who ordered on the website has no
            // app, so without this the drop-off cannot be completed. Shown
            // only once the money has landed, and only to whoever holds the
            // order's own id, which is how they got to this page.
            deliveryCode: order.status === OrderStatus.AWAITING_PAYMENT
                ? null
                : order.deliveryCode,
            placedAt: order.createdAt.toISOString(),
        };
    }

    /**
     * The order a finished Stripe session belongs to.
     *
     * The page Stripe returns to knows the session id and nothing else. The
     * session id is on the payment row, so this is one hop. It answers with
     * the same public view as publicOrder, and with nothing when the session
     * is not one of ours.
     */
    async orderForSession(sessionId: string) {
        const id = String(sessionId || "").trim();
        if (!id.startsWith("cs_")) return null;
        const { Payment } = await import("../../models/payment");
        const payment = await AppDataSource.getRepository(Payment).findOne({
            where: { providerRef: id },
        });
        if (!payment?.orderId) return null;
        return this.publicOrder(payment.orderId);
    }

    // ── internals ────────────────────────────────────────────────────

    /**
     * Empty this customer's cart, including when they have never had one.
     *
     * clearCart throws "Cart not found" for a first-time shopper, which is
     * every single person ordering from the website for the first time: the
     * very first call in the checkout threw and no web order could be placed
     * at all.
     */
    private async emptyCart(userId: string): Promise<void> {
        try {
            await this.cartService.clearCart(userId);
        } catch (e) {
            if (!/Cart not found/i.test((e as Error).message)) throw e;
        }
    }

    /**
     * The smallest concierge basket, read from the same settings row the
     * app's own checkout reads. Never guessed: two numbers would disagree
     * the first time somebody changed one of them.
     */
    private async minimumOrder(): Promise<number> {
        try {
            const { PlatformSettings } = await import("../../models/platform-settings");
            const row = await AppDataSource.getRepository(PlatformSettings).findOne({
                where: { country: "US", isActive: true },
            });
            return Number(row?.conciergeMinimumOrder ?? 30);
        } catch {
            return 30;
        }
    }

    private async requireStore(storeId: string): Promise<MerchantProfile> {
        const store = storeId
            ? await this.merchantProfileRepo.findOne({ where: { userId: storeId } })
            : null;
        if (!store || store.fulfillmentType !== FulfillmentType.CONCIERGE_PICKUP) {
            throw new SameDayError("That shop is not available.", 404);
        }
        return store;
    }

    private cleanLines(raw: unknown): SameDayLine[] {
        if (!Array.isArray(raw) || raw.length === 0) {
            throw new SameDayError("Your basket is empty.");
        }
        if (raw.length > MAX_LINES) {
            throw new SameDayError(`A Same Day basket holds up to ${MAX_LINES} different items.`);
        }
        const seen = new Set<string>();
        return raw.map((line: any) => {
            const productId = String(line?.productId ?? "").trim();
            const quantity = Math.floor(Number(line?.quantity));
            if (!productId) throw new SameDayError("One of the items has no id.");
            if (seen.has(productId)) {
                throw new SameDayError("The same item is in the basket twice.");
            }
            seen.add(productId);
            if (!Number.isFinite(quantity) || quantity < 1 || quantity > MAX_QUANTITY) {
                throw new SameDayError(`Quantities run from 1 to ${MAX_QUANTITY}.`);
            }
            return { productId, quantity };
        });
    }

    private cleanContact(raw: SameDayCheckoutInput["contact"]) {
        const name = String(raw?.name ?? "").trim();
        const email = String(raw?.email ?? "").trim().toLowerCase();
        const phone = String(raw?.phone ?? "").trim();
        if (!name) throw new SameDayError("What name should we put on the order?");
        if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
            throw new SameDayError("That email address does not look right.");
        }
        // The driver rings this on the doorstep, so a basket with no reachable
        // number is a delivery nobody can finish.
        if (phone.replace(/\D/g, "").length < 7) {
            throw new SameDayError("A phone number is needed so the driver can reach you.");
        }
        return { name: name.slice(0, 120), email: email.slice(0, 255), phone: phone.slice(0, 20) };
    }

    private cleanSubstitution(raw: unknown): SubstitutionPreference {
        if (raw === undefined || raw === null || raw === "") {
            return SubstitutionPreference.SUBSTITUTE;
        }
        if (!Object.values(SubstitutionPreference).includes(raw as SubstitutionPreference)) {
            throw new SameDayError("Choose whether to substitute or refund an out of stock item.");
        }
        return raw as SubstitutionPreference;
    }

    /**
     * Who the order belongs to.
     *
     * Matched on email first, then phone, so somebody who already has a
     * VeloDash account sees this order in the app alongside the rest. Only
     * when neither matches is a new row made, with no password on it: the
     * website does not sign anybody in, and a row nobody can log into cannot
     * be taken over.
     */
    private async resolveCustomer(contact: { name: string; email: string; phone: string }): Promise<string> {
        const existing = await this.userRepo.findOne({
            where: [{ email: contact.email }, { phoneNumber: contact.phone }],
        });
        if (existing) {
            await this.ensureBuyerProfile(existing.id, contact.name);
            return existing.id;
        }

        let user = this.userRepo.create({
            id: crypto.randomUUID(),
            email: contact.email,
            phoneNumber: contact.phone,
            passwordHash: null,
            country: "US",
            status: UserStatus.ACTIVE,
        });
        try {
            user = await this.userRepo.save(user);
        } catch (e) {
            // Two tabs, or a phone that belongs to one account and an email
            // to another. Either way somebody is already here.
            const retry = await this.userRepo.findOne({
                where: [{ email: contact.email }, { phoneNumber: contact.phone }],
            });
            if (!retry) throw e;
            await this.ensureBuyerProfile(retry.id, contact.name);
            return retry.id;
        }
        await this.ensureBuyerProfile(user.id, contact.name);
        log.info("Guest customer created from the website", { userId: user.id });
        return user.id;
    }

    /** The name the desk and the driver read. Never overwritten once set. */
    private async ensureBuyerProfile(userId: string, fullName: string): Promise<void> {
        const existing = await this.buyerProfileRepo.findOne({ where: { userId } });
        if (existing) {
            if (!existing.fullName?.trim()) {
                existing.fullName = fullName;
                await this.buyerProfileRepo.save(existing);
            }
            return;
        }
        await this.buyerProfileRepo.save(this.buyerProfileRepo.create({ userId, fullName }));
    }

}

/**
 * The app throws some of its refusals as a JSON blob, so the basket can show
 * a progress bar towards the minimum order. A browser shown that raw prints
 * `{"type":"BELOW_MOV","message":"Add $ 27.01 more..."}` at somebody trying
 * to buy milk. The sentence inside is the part meant for a person.
 */
function readableReason(e: unknown): string {
    const raw = (e as Error)?.message ?? "Something went wrong.";
    const trimmed = raw.trim();
    if (!trimmed.startsWith("{")) return trimmed;
    try {
        const parsed = JSON.parse(trimmed);
        const message = parsed?.message;
        return typeof message === "string" && message.trim() ? message.trim() : trimmed;
    } catch {
        return trimmed;
    }
}

/** What a shopper is told, which is not the same as what the desk sees. */
const PUBLIC_STATUS: Record<string, string> = {
    [OrderStatus.AWAITING_PAYMENT]: "Waiting for payment",
    [OrderStatus.PENDING_CONCIERGE]: "Paid. We are buying it from the shop",
    [OrderStatus.ORDERED_AWAITING_PREP]: "Bought. The shop is packing it",
    [OrderStatus.READY_FOR_DELIVERY]: "Packed. Finding you a driver",
    [OrderStatus.DRIVER_ASSIGNED]: "A driver is collecting it",
    [OrderStatus.PICKED_UP]: "Collected and on the way",
    [OrderStatus.IN_TRANSIT]: "On the way to you",
    [OrderStatus.DELIVERED]: "Delivered",
    [OrderStatus.COMPLETED]: "Delivered",
    [OrderStatus.CANCELLED]: "Cancelled",
    [OrderStatus.REFUNDED]: "Refunded",
};

export const sameDayOrderService = new SameDayOrderService();
