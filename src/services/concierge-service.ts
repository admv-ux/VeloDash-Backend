import { AppDataSource } from "../db/data-source";
import { Order, OrderStatus } from "../models/order";
import { MerchantProfile, FulfillmentType } from "../models/merchant-profile";
import { OrderStatusHistory } from "../models/order-status-history";
import { PlatformSettings } from "../models/platform-settings";
import { createServiceLogger } from "../utils/logger";

const log = createServiceLogger("ConciergeService");

/**
 * Concierge pickup: buying an order from a store we have no relationship
 * with.
 *
 * Our team places the order on the store's own site with our card and our own
 * phone number, so every "your order is ready" message comes to us rather
 * than to the customer. A driver is told about the job only once the store
 * says it is packed, which is the whole point: a driver who arrives to find
 * nothing ready is a driver who stops accepting these.
 *
 * Statuses, and why they are the ones they are:
 *
 *   pending_concierge      paid; nobody has bought it from the store yet
 *   ordered_awaiting_prep  bought; waiting for the store to pack it
 *   ready_for_delivery     packed; drivers can now see and claim it
 *
 * That last one is this system's existing "a driver may collect it" status.
 * The briefs call it "ready_for_pickup", but in this codebase that already
 * means "the CUSTOMER collects it" and is how customer-collection orders are
 * kept away from the driver feed. Reusing it would leak those orders to
 * drivers. The admin button keeps the operator-facing wording; the stored
 * status is the one that already means what we need.
 */

/** Two hours, per the brief. A window a customer can plan an afternoon around. */
export const WINDOW_LENGTH_MINUTES = 120;

/**
 * Where the store should send its updates when nothing is configured.
 *
 * It must be an address we watch: this is what the store texts or emails to
 * say the order is packed, and that message is the trigger for releasing the
 * job to drivers.
 */
export const DEFAULT_CONCIERGE_EMAIL = "orders@shopvelodash.com";

/**
 * The contact is one setting for the whole desk, not one per country, so it
 * lives on the same global row the shop's pricing policy uses.
 */
export const CONTACT_SETTINGS_COUNTRY = "DEFAULT";

/**
 * How far ahead the first window may start, when the store has no figure of
 * its own. Our team has to see the order, buy it, and the store has to pack
 * it, so anything sooner is a promise we cannot keep.
 */
export const DEFAULT_PREP_MINUTES = 90;

/** Windows start on the hour, so they read as "11:00 to 1:00", not "11:17". */
const SLOT_STEP_MINUTES = 60;

/** How many windows to offer. Four covers most of a working day. */
const SLOTS_OFFERED = 4;

export interface DeliveryWindow {
    start: Date;
    end: Date;
    /** "11:00 AM - 1:00 PM", ready to show. */
    label: string;
}

function addMinutes(d: Date, minutes: number): Date {
    return new Date(d.getTime() + minutes * 60_000);
}

function formatWindow(start: Date, end: Date, timeZone?: string): string {
    const fmt = (d: Date) =>
        d.toLocaleTimeString("en-US", {
            hour: "numeric",
            minute: "2-digit",
            ...(timeZone ? { timeZone } : {}),
        });
    return `${fmt(start)} - ${fmt(end)}`;
}

/**
 * The windows a customer may choose from.
 *
 * Exported and pure so it can be tested without a database: the arithmetic
 * here is the part that would quietly promise a delivery in the past.
 */
export function buildDeliveryWindows(
    now: Date,
    prepMinutes: number = DEFAULT_PREP_MINUTES,
    timeZone?: string,
): DeliveryWindow[] {
    // Never offer a window that opens before we could realistically have the
    // goods in a driver's hands.
    const earliest = addMinutes(now, Math.max(prepMinutes, 0));

    // Round UP to the next slot boundary. Rounding down would hand back a
    // window that has already started.
    const start = new Date(earliest);
    start.setSeconds(0, 0);
    if (start.getMinutes() > 0) {
        start.setMinutes(0);
        start.setTime(start.getTime() + SLOT_STEP_MINUTES * 60_000);
    }

    const windows: DeliveryWindow[] = [];
    for (let i = 0; i < SLOTS_OFFERED; i++) {
        const s = addMinutes(start, i * SLOT_STEP_MINUTES);
        const e = addMinutes(s, WINDOW_LENGTH_MINUTES);
        windows.push({ start: s, end: e, label: formatWindow(s, e, timeZone) });
    }
    return windows;
}

/**
 * Is this window still one we offered?
 *
 * Checked server-side at checkout, because the list the browser was shown
 * may be minutes old and a customer must not be able to post back a slot
 * that has since passed.
 */
export function isWindowAcceptable(
    start: Date,
    end: Date,
    now: Date,
    prepMinutes: number = DEFAULT_PREP_MINUTES,
): boolean {
    if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) return false;
    if (end <= start) return false;

    // Allow a small grace so a customer who sat on the checkout page for a
    // minute is not bounced for it.
    const GRACE_MINUTES = 10;
    const earliest = addMinutes(now, Math.max(prepMinutes, 0) - GRACE_MINUTES);
    if (start < earliest) return false;

    const lengthMinutes = (end.getTime() - start.getTime()) / 60_000;
    return Math.abs(lengthMinutes - WINDOW_LENGTH_MINUTES) < 1;
}

export class ConciergeService {
    private orderRepo = AppDataSource.getRepository(Order);
    private merchantProfileRepo = AppDataSource.getRepository(MerchantProfile);
    private historyRepo = AppDataSource.getRepository(OrderStatusHistory);
    private settingsRepo = AppDataSource.getRepository(PlatformSettings);

    /** Is this store one we buy from rather than one that sells through us? */
    async isConciergeStore(merchantUserId: string): Promise<boolean> {
        const profile = await this.merchantProfileRepo.findOne({
            where: { userId: merchantUserId },
        });
        return profile?.fulfillmentType === FulfillmentType.CONCIERGE_PICKUP;
    }

    async getStoreProfile(merchantUserId: string): Promise<MerchantProfile | null> {
        return this.merchantProfileRepo.findOne({ where: { userId: merchantUserId } });
    }

    /** The windows to show at checkout for this store. */
    async windowsForStore(merchantUserId: string, now: Date = new Date()): Promise<DeliveryWindow[]> {
        const profile = await this.getStoreProfile(merchantUserId);
        return buildDeliveryWindows(
            now,
            profile?.conciergePrepMinutes ?? DEFAULT_PREP_MINUTES,
            profile?.timezone,
        );
    }

    /** Everything waiting on our team, oldest first. */
    async queue(): Promise<Order[]> {
        return this.orderRepo.find({
            where: [
                { status: OrderStatus.PENDING_CONCIERGE },
                { status: OrderStatus.ORDERED_AWAITING_PREP },
            ],
            relations: ["customer", "merchant"],
            order: { createdAt: "ASC" },
        });
    }

    /**
     * The contact a concierge order is placed under at the store.
     *
     * Read rather than written on the screen because it decides where the
     * store's "your order is ready" message lands. Put the customer's details
     * in and we never hear it, so the job is never released to a driver and
     * the order simply sits there.
     */
    async contact(): Promise<{ email: string; phone: string | null }> {
        const settings = await this.settingsRepo.findOne({
            where: { country: CONTACT_SETTINGS_COUNTRY },
        });
        return {
            email: settings?.conciergeContactEmail || DEFAULT_CONCIERGE_EMAIL,
            phone: settings?.conciergeContactPhone ?? null,
        };
    }

    /**
     * Change where the store writes to us. Validated here rather than in the
     * controller because an unreachable address silently strands every order
     * placed after it is saved.
     */
    async setContact(input: {
        email?: string;
        phone?: string | null;
    }): Promise<{ email: string; phone: string | null }> {
        const email = input.email?.trim();
        if (email !== undefined && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
            throw new Error("A valid contact email is required");
        }
        const phone = input.phone === undefined ? undefined : input.phone?.trim() || null;

        let settings = await this.settingsRepo.findOne({
            where: { country: CONTACT_SETTINGS_COUNTRY },
        });
        if (!settings) {
            settings = this.settingsRepo.create({
                country: CONTACT_SETTINGS_COUNTRY,
            } as Partial<PlatformSettings>) as PlatformSettings;
        }
        if (email !== undefined) settings!.conciergeContactEmail = email;
        if (phone !== undefined) settings!.conciergeContactPhone = phone;
        await this.settingsRepo.save(settings!);

        log.info("Concierge contact changed", { email: settings!.conciergeContactEmail });
        return {
            email: settings!.conciergeContactEmail || DEFAULT_CONCIERGE_EMAIL,
            phone: settings!.conciergeContactPhone ?? null,
        };
    }

    private async record(
        order: Order,
        from: OrderStatus,
        to: OrderStatus,
        changedBy: string | null,
        note?: string,
    ) {
        try {
            await this.historyRepo.save(
                this.historyRepo.create({
                    orderId: order.id,
                    fromStatus: from,
                    toStatus: to,
                    changedBy,
                    changedByRole: "admin",
                    note: note ?? null,
                }),
            );
        } catch (err) {
            // History is for us, not for the customer. Losing a row must not
            // roll back the status change the operator just made.
            log.warn("Could not write concierge status history", {
                orderId: order.id,
                error: (err as Error).message,
            });
        }
    }

    /**
     * Step 3: our team has bought the order from the store.
     *
     * Records what the driver will need to say at the counter.
     */
    async markOrdered(
        orderId: string,
        details: {
            confirmationCode: string;
            pickupName: string;
            pickupInstructions?: string | null;
            storeZipCode?: string | null;
            storeAddress?: string | null;
        },
        adminId: string | null,
    ): Promise<Order> {
        const order = await this.orderRepo.findOne({ where: { id: orderId } });
        if (!order) throw new Error("Order not found");

        if (order.status !== OrderStatus.PENDING_CONCIERGE) {
            throw new Error(
                `Order is ${order.status}, not ${OrderStatus.PENDING_CONCIERGE}`,
            );
        }
        if (!details.confirmationCode?.trim()) {
            throw new Error("A store confirmation number is required");
        }
        if (!details.pickupName?.trim()) {
            throw new Error("A pickup name is required");
        }

        const previous = order.status;
        order.conciergeConfirmationCode = details.confirmationCode.trim();
        order.conciergePickupName = details.pickupName.trim();
        order.conciergePickupInstructions = details.pickupInstructions?.trim() || null;
        if (details.storeZipCode) order.storeZipCode = details.storeZipCode.trim();
        if (details.storeAddress) order.storeAddress = details.storeAddress.trim();
        order.conciergeOrderedAt = new Date();
        order.status = OrderStatus.ORDERED_AWAITING_PREP;

        const saved = await this.orderRepo.save(order);
        await this.record(saved, previous, saved.status, adminId, "Placed with the store");
        log.info("Concierge order placed with store", {
            orderId, confirmation: order.conciergeConfirmationCode,
        });
        return saved;
    }

    /**
     * Step 4: the store says it is packed. This is the button that opens the
     * job to drivers.
     */
    async markReadyForPickup(orderId: string, adminId: string | null): Promise<Order> {
        const order = await this.orderRepo.findOne({ where: { id: orderId } });
        if (!order) throw new Error("Order not found");

        if (order.status !== OrderStatus.ORDERED_AWAITING_PREP) {
            throw new Error(
                `Order is ${order.status}, not ${OrderStatus.ORDERED_AWAITING_PREP}`,
            );
        }
        // A driver sent to a counter without a confirmation number cannot
        // collect anything, so this is a hard stop rather than a warning.
        if (!order.conciergeConfirmationCode || !order.conciergePickupName) {
            throw new Error(
                "Log the store confirmation number and pickup name before dispatching",
            );
        }
        if (!order.storeZipCode) {
            throw new Error("Log the store zip code before dispatching");
        }

        const previous = order.status;
        order.status = OrderStatus.READY_FOR_DELIVERY;
        order.readyAt = new Date();

        const saved = await this.orderRepo.save(order);
        await this.record(saved, previous, saved.status, adminId, "Store confirmed packed");
        log.info("Concierge order released to drivers", {
            orderId, zip: order.storeZipCode,
        });
        return saved;
    }
}

export const conciergeService = new ConciergeService();
