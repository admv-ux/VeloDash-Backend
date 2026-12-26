import { AppDataSource } from "../db/data-source";
import { IsNull, Not, LessThan } from "typeorm";
import {
    Order,
    OrderStatus,
    PickupHandoffType,
    ConciergeVerificationMethod,
} from "../models/order";
import { MerchantProfile, FulfillmentType } from "../models/merchant-profile";
import {
    TIER_LEAD_MINUTES,
    TIER_CLOSING_BUFFER_MINUTES,
    ConciergeTier,
    PickupSupport,
    chainBySlug,
    normaliseZip,
    isLaunchZip,
    LAUNCH_AREAS,
    LaunchArea,
    nearbyZipRule,
} from "../config/concierge-chains";
import { MerchantVerificationStatus } from "../models/merchant-profile";
import { User, UserStatus } from "../models/user";
import { Role, RoleType } from "../models/role";
import { UserRole, RoleStatus } from "../models/user-role";
import { v4 as uuidv4 } from "uuid";
import { OrderStatusHistory } from "../models/order-status-history";
import { MerchantOperatingHours } from "../models/merchant-operating-hours";
import { ConciergeStoreAccount } from "../models/concierge-store-account";
import { PlatformSettings } from "../models/platform-settings";
import { createServiceLogger } from "../utils/logger";
import { WalletService } from "./wallet-service";
import { NotificationService } from "./notification-service";
import { NotificationType } from "../models/notification";
import { formatCurrency } from "../utils/currency";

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
 * Clean a list of service areas typed by a person into one the rule can use.
 *
 * Zips are text: 07102 is not 7102, so a number that lost its leading zero
 * on the way through a form is dropped rather than quietly matched against
 * the wrong city. An area with no usable zip is dropped whole, because an
 * empty patch would silently swallow every store in the one before it.
 */
export function cleanServiceAreas(raw: unknown): LaunchArea[] {
    if (!Array.isArray(raw)) return [];
    const out: LaunchArea[] = [];
    for (const item of raw) {
        const city = String((item as any)?.city ?? "").trim();
        const state = String((item as any)?.state ?? "").trim().toUpperCase();
        const source: unknown[] = Array.isArray((item as any)?.zips) ? (item as any).zips : [];
        const zips: string[] = [
            ...new Set(
                source
                    .map((z) => normaliseZip(String(z ?? "")))
                    .filter((z): z is string => z !== null),
            ),
        ];
        if (!city || zips.length === 0) continue;
        out.push({ city, state, zips });
    }
    return out;
}

/**
 * The key an item's picture is filed under.
 *
 * Menus spell the same thing a dozen ways: "Big Mac", "Big Mac®",
 * "BIG MAC  (Meal)". Case, punctuation and runs of spaces are all noise, so
 * they come out, and what is left is what two branches of a chain agree on.
 */
export function itemImageKey(name: string | null | undefined): string {
    return String(name ?? "")
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, " ")
        .trim()
        .slice(0, 120);
}

/** Where one chain's picture for an item is filed. */
export function chainItemKey(chainSlug: string | null | undefined, name: string): string {
    return `${chainSlug || "*"}/${itemImageKey(name)}`;
}

/**
 * Merge the chain marks off several settings rows, oldest first so the most
 * recently touched row wins a chain both of them name.
 *
 * Pure, because the rule it encodes is the whole of why a dozen saved logos
 * could look wiped and is worth a test of its own.
 */
export function gatherLogos(
    rows: Array<{ conciergeChainLogos?: Record<string, string> | null; updatedAt?: Date | null }>,
): Record<string, string> {
    const out: Record<string, string> = {};
    for (const row of [...rows].sort((a, b) => Number(a.updatedAt ?? 0) - Number(b.updatedAt ?? 0))) {
        for (const [slug, url] of Object.entries(row.conciergeChainLogos || {})) {
            if (typeof url === "string" && url.trim()) out[slug] = url.trim();
        }
    }
    return out;
}

/**
 * How far ahead the first window may start, when the store has no figure of
 * its own. Our team has to see the order, buy it, and the store has to pack
 * it, so anything sooner is a promise we cannot keep.
 */
export const DEFAULT_PREP_MINUTES = 90;

/** Windows start on the hour, so they read as "11:00 to 1:00", not "11:17". */
/**
 * How long a released job may sit unclaimed before we tell the team.
 *
 * Twelve minutes because the shopping is already bought and on a shelf by
 * then: the customer's window is running and nothing fixes itself.
 */
export const UNCLAIMED_ALERT_MINUTES = 12;

/** Ceiling on a single dispatch boost, so a slip of the keyboard cannot pay out a fortune. */
export const MAX_DISPATCH_BOOST = 50;

/**
 * Added automatically when a driver drops a concierge job.
 *
 * Small on purpose. The point is not the money, it is that the job jumps to
 * every driver in the sorting area at once instead of waiting out the local
 * first refusal again: the shopping is already bought and sitting on a shelf,
 * and the window does not pause while we look for somebody else.
 */
export const CANCEL_REDISPATCH_BOOST = 3;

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
 * "2:00 PM - 4:00 PM", or null when there is no window.
 *
 * Exported because three different notifications read the window back to the
 * customer, and three hand-rolled formatters is three chances to print a slot
 * that does not match the one they picked.
 */
export function formatWindowRange(
    start: Date | string | null | undefined,
    end: Date | string | null | undefined,
    timeZone?: string,
): string | null {
    if (!start || !end) return null;
    const from = new Date(start);
    const to = new Date(end);
    if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) return null;
    return formatWindow(from, to, timeZone);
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
    /**
     * When the shop shuts today, and how long before that we stop offering
     * slots. A window that opens ten minutes before closing is a window the
     * store cannot pack, and we would have taken the money for it.
     */
    closing?: { closeAt: Date | null; bufferMinutes: number } | null,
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

    const cutoff =
        closing?.closeAt instanceof Date && !Number.isNaN(closing.closeAt.getTime())
            ? addMinutes(closing.closeAt, -Math.max(closing.bufferMinutes, 0))
            : null;

    const windows: DeliveryWindow[] = [];
    for (let i = 0; i < SLOTS_OFFERED; i++) {
        const s = addMinutes(start, i * SLOT_STEP_MINUTES);
        const e = addMinutes(s, WINDOW_LENGTH_MINUTES);
        // Past the cutoff there is nothing to offer today, and later slots are
        // later still, so stop rather than skip.
        if (cutoff && s > cutoff) break;
        windows.push({ start: s, end: e, label: formatWindow(s, e, timeZone) });
    }
    return windows;
}

/**
 * When this store shuts on the day a window would open.
 *
 * Exported and pure for the same reason as the window arithmetic: a wrong
 * answer here sells a slot the store cannot pack, and that is only visible
 * once somebody has paid.
 *
 * Returns null when we have no hours on file, which means "do not restrict".
 * Guessing a closing time would be worse than not having one: it would hide
 * perfectly good slots on every store nobody has filled hours in for.
 */
export function closingTimeFor(
    hours: Array<{ dayOfWeek: number; openTime: string; closeTime: string; isClosed: boolean }>,
    on: Date,
): Date | null {
    const today = hours.find((h) => h.dayOfWeek === on.getDay());
    if (!today) return null;
    // Shut all day: nothing opens, so the cutoff is now.
    if (today.isClosed) return on;

    const [h, m] = (today.closeTime || "").split(":").map(Number);
    if (!Number.isFinite(h) || !Number.isFinite(m)) return null;

    const closeAt = new Date(on);
    closeAt.setHours(h, m, 0, 0);
    // A close time earlier in the day than the open time means it runs past
    // midnight, e.g. open 11:00, close 02:00.
    const [oh, om] = (today.openTime || "").split(":").map(Number);
    if (Number.isFinite(oh) && Number.isFinite(om)) {
        const openAt = new Date(on);
        openAt.setHours(oh, om, 0, 0);
        if (closeAt <= openAt) closeAt.setDate(closeAt.getDate() + 1);
    }
    return closeAt;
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

/**
 * How far ahead this store's earliest window may open.
 *
 * A figure on the store wins, because an operator who typed one knows
 * something about that branch. Otherwise the shelf decides: hot food needs
 * less notice than a trolley of groceries someone has to pick.
 *
 * Takes the profile rather than the minutes so the caller cannot accidentally
 * pass the raw column and lose the tier fallback, which is the whole point.
 */
export function leadMinutesFor(
    profile: Pick<MerchantProfile, "conciergePrepMinutes" | "conciergeTier"> | null | undefined,
): number {
    const own = profile?.conciergePrepMinutes;
    if (typeof own === "number" && Number.isFinite(own) && own >= 0) return own;
    const tier = profile?.conciergeTier;
    if (tier && TIER_LEAD_MINUTES[tier] !== undefined) return TIER_LEAD_MINUTES[tier];
    return DEFAULT_PREP_MINUTES;
}

/**
 * What a concierge store calls itself on the merchant side. Matches the
 * business types a real merchant can sign up as, so these stores sort and
 * filter alongside everything else rather than forming a fourth kind.
 */
/**
 * A deterministic address for a store's own account.
 *
 * Ours, never a real person's, and distinct per branch: two Walmarts in one
 * zip would otherwise collide on the same address and the second would fail
 * to save.
 */
function branchEmail(slug: string, zip: string, branch: string | null): string {
    const suffix = branch
        ? `-${branch.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "")}`
        : "";
    return `store+${slug}-${zip}${suffix}@shopvelodash.com`;
}

const BUSINESS_CATEGORY_BY_TIER: Record<ConciergeTier, string> = {
    [ConciergeTier.GROCERY_RETAIL]: "Grocery Store",
    [ConciergeTier.FAST_FOOD]: "Restaurant",
    [ConciergeTier.PHARMACY_OTC]: "Pharmacy",
};

export class ConciergeService {
    private orderRepo = AppDataSource.getRepository(Order);
    private merchantProfileRepo = AppDataSource.getRepository(MerchantProfile);
    private historyRepo = AppDataSource.getRepository(OrderStatusHistory);
    private settingsRepo = AppDataSource.getRepository(PlatformSettings);
    private userRepo = AppDataSource.getRepository(User);
    private roleRepo = AppDataSource.getRepository(Role);
    private userRoleRepo = AppDataSource.getRepository(UserRole);
    private hoursRepo = AppDataSource.getRepository(MerchantOperatingHours);
    private storeAccountRepo = AppDataSource.getRepository(ConciergeStoreAccount);
    private walletService = new WalletService();
    private notifications = new NotificationService();

    /** Is this store one we buy from rather than one that sells through us? */
    async isConciergeStore(merchantUserId: string): Promise<boolean> {
        const profile = await this.merchantProfileRepo.findOne({
            where: { userId: merchantUserId },
        });
        return profile?.fulfillmentType === FulfillmentType.CONCIERGE_PICKUP;
    }

    /**
     * The storefront a chain's catalogue is imported into.
     *
     * One store per chain per zip, because that is the unit a price belongs
     * to: a Walmart in Brentwood and a Walmart in Hollywood are different
     * shelves at different prices, and an import has to land on exactly one
     * of them. Calling this twice for the same pair returns the first store
     * rather than making a second, so a re-run during setup is harmless.
     */
    async provisionStore(input: {
        chainSlug: string;
        zip: string;
        address?: string | null;
        /**
         * Which branch, when a zip holds more than one. A single zip often
         * has three or four of the same chain, and they are different shops
         * with different shelves, so the name has to tell them apart or an
         * import lands on whichever one was made first.
         */
        branch?: string | null;
    }): Promise<{
        created: boolean;
        merchantId: string;
        businessName: string;
        tier: ConciergeTier;
        inLaunchArea: boolean;
    }> {
        const chain = chainBySlug(input.chainSlug);
        if (!chain) throw new Error(`Unknown concierge chain: ${input.chainSlug}`);

        const zip = normaliseZip(input.zip);
        if (!zip) throw new Error("A five digit store zip code is required");

        // A chain with no online ordering cannot be served at all yet: an
        // order placed against it could never be bought. Better to refuse the
        // store than to let a catalogue appear that takes orders we cannot
        // fulfil.
        if (chain.pickupSupport === PickupSupport.NONE) {
            throw new Error(
                `${chain.name} has no online pickup, so it cannot be served yet`,
            );
        }

        const branch = input.branch?.trim() || null;
        const businessName = branch
            ? `${chain.name} - ${zip} (${branch})`
            : `${chain.name} - ${zip}`;

        // Matched on the full name, so a second Walmart in the same zip is a
        // new store rather than a silent no-op on the first one.
        const existing = await this.merchantProfileRepo.findOne({
            where: { conciergeChainSlug: chain.slug, storeZipCode: zip, businessName },
        });
        if (existing) {
            return {
                created: false,
                merchantId: existing.userId,
                businessName: existing.businessName,
                tier: existing.conciergeTier ?? chain.tier,
                inLaunchArea: isLaunchZip(zip),
            };
        }

        const userId = uuidv4();
        const user = this.userRepo.create({
            id: userId,
            // Deterministic and ours, so the store never collides with a real
            // person's account and a re-provision is recognisable.
            email: branchEmail(chain.slug, zip, branch),
            // Every chain on the list is a US one. Stated, so the country
            // filter on the driver job board never offers a Ghana driver a
            // Walmart in Houston.
            country: "US",
            status: UserStatus.ACTIVE,
        });
        await this.userRepo.save(user);

        const profile = this.merchantProfileRepo.create({
            userId,
            businessName,
            businessEmail: user.email,
            category: BUSINESS_CATEGORY_BY_TIER[chain.tier],
            // We are the ones buying here, so there is no application to
            // approve. Left pending, the catalogue imports and never shows.
            status: MerchantVerificationStatus.APPROVED,
            address: input.address?.trim() || businessName,
            fulfillmentType: FulfillmentType.CONCIERGE_PICKUP,
            storeZipCode: zip,
            storePickupAddress: input.address?.trim() || null,
            conciergeTier: chain.tier,
            conciergeChainSlug: chain.slug,
            // The chain's mark, if an admin has set one. It is also what a
            // product with no picture of its own falls back to, so a
            // storefront with a logo never shows a shelf of grey boxes.
            logoUrl: await this.chainLogo(chain.slug),
            // Left null on purpose: the tier's lead time applies until
            // someone who knows this branch overrides it.
            conciergePrepMinutes: null,
            isOpen: true,
        });
        await this.merchantProfileRepo.save(profile);

        const role = await this.roleRepo.findOne({ where: { name: RoleType.MERCHANT } });
        if (role) {
            await this.userRoleRepo.save(
                this.userRoleRepo.create({
                    userId,
                    roleId: role.id,
                    status: RoleStatus.APPROVED,
                }),
            );
        }

        log.info("Provisioned a concierge store", {
            chain: chain.slug,
            zip,
            merchantId: userId,
            inLaunchArea: isLaunchZip(zip),
        });

        return {
            created: true,
            merchantId: userId,
            businessName,
            tier: chain.tier,
            inLaunchArea: isLaunchZip(zip),
        };
    }

    async getStoreProfile(merchantUserId: string): Promise<MerchantProfile | null> {
        return this.merchantProfileRepo.findOne({ where: { userId: merchantUserId } });
    }

    /** The windows to show at checkout for this store. */
    async windowsForStore(merchantUserId: string, now: Date = new Date()): Promise<DeliveryWindow[]> {
        const profile = await this.getStoreProfile(merchantUserId);

        // Paused by us, for a holiday or a zip we have nobody in this week.
        // No windows at all, rather than windows nobody can serve.
        if (profile?.conciergePausedUntil && new Date(profile.conciergePausedUntil) > now) {
            return [];
        }

        const hours = await this.hoursRepo.find({ where: { merchantId: merchantUserId } });
        const closeAt = closingTimeFor(hours, now);
        const tier = profile?.conciergeTier ?? null;
        const bufferMinutes = tier
            ? TIER_CLOSING_BUFFER_MINUTES[tier]
            : TIER_CLOSING_BUFFER_MINUTES[ConciergeTier.GROCERY_RETAIL];

        return buildDeliveryWindows(now, leadMinutesFor(profile), profile?.timezone, {
            closeAt,
            bufferMinutes,
        });
    }

    /**
     * May this window still be booked at this store?
     *
     * Checked at checkout rather than trusted from the browser. Three ways a
     * slot that was on screen a minute ago is no longer real: the store has
     * been paused, the slot has drifted inside the lead time, or it now opens
     * too close to closing for the store to pack it. Throws with the reason,
     * because the customer has to be told which.
     */
    async assertWindowBookable(
        merchantUserId: string,
        start: Date,
        end: Date,
        now: Date = new Date(),
    ): Promise<void> {
        const profile = await this.getStoreProfile(merchantUserId);

        if (profile?.conciergePausedUntil && new Date(profile.conciergePausedUntil) > now) {
            throw new Error(
                profile.conciergePauseReason
                    ? `This store is not taking orders: ${profile.conciergePauseReason}`
                    : "This store is not taking orders at the moment.",
            );
        }

        if (!isWindowAcceptable(start, end, now, leadMinutesFor(profile))) {
            throw new Error("That delivery window is no longer available. Please pick another.");
        }

        const hours = await this.hoursRepo.find({ where: { merchantId: merchantUserId } });
        const closeAt = closingTimeFor(hours, start);
        if (closeAt) {
            const tier = profile?.conciergeTier ?? ConciergeTier.GROCERY_RETAIL;
            const cutoff = addMinutes(closeAt, -TIER_CLOSING_BUFFER_MINUTES[tier]);
            if (start > cutoff) {
                throw new Error(
                    "The store closes too soon to pack that window. Please pick an earlier one.",
                );
            }
        }
    }

    /**
     * Pause or resume a branch.
     *
     * Ours rather than the merchant's switch: a public holiday, a chain that
     * has stopped taking pickup orders, or a zip we have no drivers in this
     * week. Passing no date resumes it.
     */
    async setPause(
        merchantUserId: string,
        until: Date | null,
        reason: string | null,
    ): Promise<MerchantProfile> {
        const profile = await this.merchantProfileRepo.findOne({
            where: { userId: merchantUserId },
        });
        if (!profile) throw new Error("Store not found");
        if (profile.fulfillmentType !== FulfillmentType.CONCIERGE_PICKUP) {
            throw new Error("That store is not a concierge storefront");
        }
        if (until && Number.isNaN(until.getTime())) {
            throw new Error("A valid pause date is required");
        }

        profile.conciergePausedUntil = until;
        profile.conciergePauseReason = until ? reason?.trim() || null : null;
        const saved = await this.merchantProfileRepo.save(profile);
        log.info(until ? "Concierge store paused" : "Concierge store resumed", {
            merchantId: merchantUserId, until, reason: profile.conciergePauseReason,
        });
        return saved;
    }

    /**
     * Everything waiting on our team, most urgent window first.
     *
     * Sorted by the window rather than by age because the window is the
     * promise: an order placed an hour ago for a slot this afternoon is less
     * urgent than one placed a minute ago for a slot that opens shortly.
     * Orders with no window fall to the end, where createdAt breaks the tie.
     *
     * The merchant profile is loaded two levels down on purpose. The card
     * has to name the chain, and `merchant` alone does not carry it.
     */
    async queue(): Promise<Order[]> {
        return this.orderRepo.find({
            where: [
                { status: OrderStatus.PENDING_CONCIERGE },
                { status: OrderStatus.ORDERED_AWAITING_PREP },
            ],
            relations: { customer: { buyerProfile: true }, merchant: { merchantProfile: true } },
            order: { deliveryWindowStart: { direction: "ASC", nulls: "LAST" }, createdAt: "ASC" },
        });
    }

    /**
     * Jobs that were released to drivers and that nobody has taken.
     *
     * Kept apart from the main queue because the team's next move is not the
     * same: these are already bought and already packed, so the clock on the
     * customer's window is running and the only fix is to widen the search or
     * raise the pay.
     */
    async unclaimed(): Promise<Order[]> {
        return this.orderRepo.find({
            where: {
                status: OrderStatus.READY_FOR_DELIVERY,
                driverId: IsNull(),
                conciergeUnclaimedAlertAt: Not(IsNull()),
            },
            relations: { customer: { buyerProfile: true }, merchant: { merchantProfile: true } },
            order: { deliveryWindowEnd: { direction: "ASC", nulls: "LAST" } },
        });
    }

    /**
     * Jobs where the driver is standing at a store that has nothing for them.
     *
     * Only the ones still at the counter: once the bag is collected the
     * report is history, and leaving them listed would bury the live ones.
     */
    async storeDelays(): Promise<Order[]> {
        return this.orderRepo.find({
            where: {
                status: OrderStatus.DRIVER_ASSIGNED,
                conciergeStoreDelayReportedAt: Not(IsNull()),
            },
            relations: { customer: { buyerProfile: true }, merchant: { merchantProfile: true } },
            order: { conciergeStoreDelayReportedAt: "ASC" },
        });
    }

    /**
     * Flag released jobs no driver has taken within the grace period.
     *
     * Marked once rather than every sweep, so the team sees one alert per
     * order instead of a new one each minute. Returns how many were newly
     * flagged, for the log line.
     */
    async flagUnclaimed(afterMinutes = UNCLAIMED_ALERT_MINUTES): Promise<number> {
        const cutoff = new Date(Date.now() - afterMinutes * 60_000);
        const stale = await this.orderRepo.find({
            where: {
                status: OrderStatus.READY_FOR_DELIVERY,
                driverId: IsNull(),
                conciergeUnclaimedAlertAt: IsNull(),
                storeZipCode: Not(IsNull()),
                readyAt: LessThan(cutoff),
            },
        });
        if (stale.length === 0) return 0;

        const now = new Date();
        for (const order of stale) {
            order.conciergeUnclaimedAlertAt = now;
        }
        await this.orderRepo.save(stale);
        log.warn("Concierge jobs unclaimed past the grace period", {
            count: stale.length,
            afterMinutes,
            orders: stale.map((o) => o.orderNumber),
        });
        return stale.length;
    }

    /**
     * Widen the search and raise the pay on a job nobody took.
     *
     * The boost is paid to the driver in full on settlement, out of our own
     * margin, which is what makes it worth taking. Applied once: calling it
     * again on the same order raises the boost rather than stacking a second
     * one, so a nervous operator cannot quietly double the payout.
     */
    async boostDispatch(
        orderId: string,
        amount: number,
        adminId: string | null,
    ): Promise<Order> {
        const order = await this.orderRepo.findOne({ where: { id: orderId } });
        if (!order) throw new Error("Order not found");
        if (!order.storeZipCode) {
            throw new Error("Order is not a concierge pickup");
        }
        if (order.driverId) {
            throw new Error("Order is already with a driver");
        }
        if (order.status !== OrderStatus.READY_FOR_DELIVERY) {
            throw new Error(`Order is ${order.status}, not ${OrderStatus.READY_FOR_DELIVERY}`);
        }
        if (!Number.isFinite(amount) || amount < 0) {
            throw new Error("A boost amount is required");
        }
        if (amount > MAX_DISPATCH_BOOST) {
            throw new Error(`A boost cannot be more than ${MAX_DISPATCH_BOOST}`);
        }

        order.conciergeDispatchBoost = Math.round(amount * 100) / 100;
        order.conciergeDispatchBoostedAt = new Date();
        const saved = await this.orderRepo.save(order);
        await this.record(
            saved,
            saved.status,
            saved.status,
            adminId,
            `Dispatch widened, driver pay boosted by ${order.conciergeDispatchBoost}`,
        );
        log.info("Concierge dispatch boosted", {
            orderId, zip: order.storeZipCode, boost: order.conciergeDispatchBoost,
        });
        return saved;
    }

    /**
     * A driver dropped a job the store has already packed.
     *
     * Nobody has to notice for this to happen: the job is opened to the whole
     * area immediately and the pay goes up a little, because the alternative
     * is a bag of groceries going warm on a shelf while the clock runs. The
     * desk is told, and can still boost it further by hand.
     */
    async redispatchAfterCancel(orderId: string): Promise<Order | null> {
        const order = await this.orderRepo.findOne({ where: { id: orderId } });
        if (!order || !order.storeZipCode) return null;

        const raised = Math.min(
            MAX_DISPATCH_BOOST,
            Number(order.conciergeDispatchBoost || 0) + CANCEL_REDISPATCH_BOOST,
        );
        order.conciergeDispatchBoost = Math.round(raised * 100) / 100;
        order.conciergeDispatchBoostedAt = new Date();
        // Back on the desk's urgent list even if it was flagged once before,
        // because a dropped job is a new problem, not the old one continuing.
        order.conciergeUnclaimedAlertAt = new Date();
        // A driver who gave up at the counter tells us nothing about the next
        // one, and leaving it set would keep the order on the delay list.
        order.conciergeStoreDelayReportedAt = null;
        order.conciergeStoreDelayNote = null;
        const saved = await this.orderRepo.save(order);
        await this.record(
            saved,
            saved.status,
            saved.status,
            null,
            `Driver dropped it, reopened to the whole area with ${order.conciergeDispatchBoost} on the pay`,
        );
        log.warn("Concierge job reopened after a driver cancelled", {
            orderId, zip: order.storeZipCode, boost: order.conciergeDispatchBoost,
        });
        return saved;
    }

    /**
     * The driver says the store is not ready for them.
     *
     * Recorded rather than acted on automatically: whether to wait, to chase
     * the store or to release the driver is a judgement call, and the team
     * making it needs to know the store is running late either way. First
     * report wins, so a driver tapping twice does not reset the clock.
     */
    async reportStoreDelay(
        orderId: string,
        driverId: string,
        note: string | null,
    ): Promise<Order> {
        const order = await this.orderRepo.findOne({ where: { id: orderId } });
        if (!order) throw new Error("Order not found");
        if (order.driverId !== driverId) {
            throw new Error("This delivery is not yours");
        }
        if (!order.storeZipCode) {
            throw new Error("Order is not a concierge pickup");
        }

        const trimmed = note?.trim() || null;
        if (!order.conciergeStoreDelayReportedAt) {
            order.conciergeStoreDelayReportedAt = new Date();
        }
        if (trimmed) order.conciergeStoreDelayNote = trimmed;

        const saved = await this.orderRepo.save(order);
        await this.record(
            saved,
            saved.status,
            saved.status,
            driverId,
            trimmed ? `Driver reported a store delay: ${trimmed}` : "Driver reported a store delay",
        );
        log.warn("Driver reported a concierge store delay", {
            orderId, orderNumber: order.orderNumber, zip: order.storeZipCode,
        });
        return saved;
    }

    /**
     * The driver is at the store, in a numbered bay or at the counter.
     *
     * Curbside is the case that needs it: the order was placed on our account,
     * so the store's "I have arrived" button is ours to press, not the
     * driver's. First tap wins, and a stall number sent later still lands, so
     * a driver who taps before reading the bay sign is not stuck.
     */
    async markArrived(
        orderId: string,
        driverId: string,
        stall: string | null,
    ): Promise<Order> {
        const order = await this.orderRepo.findOne({ where: { id: orderId } });
        if (!order) throw new Error("Order not found");
        if (order.driverId !== driverId) throw new Error("This delivery is not yours");
        if (!order.storeZipCode) throw new Error("Order is not a concierge pickup");

        const bay = stall?.trim().slice(0, 20) || null;
        const first = !order.conciergeArrivedAt;
        if (first) order.conciergeArrivedAt = new Date();
        if (bay) order.conciergeStallNumber = bay;

        const saved = await this.orderRepo.save(order);
        if (first || bay) {
            await this.record(
                saved,
                saved.status,
                saved.status,
                driverId,
                bay ? `Driver is at the store, bay ${bay}` : "Driver is at the store",
            );
        }
        log.info("Driver arrived at a concierge store", {
            orderId, orderNumber: order.orderNumber, stall: bay,
        });
        return saved;
    }

    /**
     * The shops we can actually buy from in a zip, for a public page.
     *
     * Deliberately the storefronts that exist rather than the list of chains
     * we hold accounts with: a Walmart in the chain list is not a Walmart we
     * can collect from in 90015 unless somebody has set that branch up. Names
     * and shelf only. Nothing here says where a catalogue came from, what a
     * membership costs us or how an order is placed.
     */
    async publicStoresInZip(zip: string): Promise<Array<{
        name: string;
        tier: string | null;
        logoUrl: string | null;
    }>> {
        const normalised = normaliseZip(zip);
        if (!normalised) return [];
        const profiles = await this.merchantProfileRepo.find({
            where: {
                fulfillmentType: FulfillmentType.CONCIERGE_PICKUP,
                storeZipCode: normalised,
            },
            order: { businessName: "ASC" },
        });
        return profiles
            .filter((p) => {
                // A row flagged concierge by hand, with no chain behind it,
                // is a half-finished setup rather than a shop we can send
                // anyone to. Production has one.
                if (!p.conciergeChainSlug) return false;
                // A branch paused for a holiday is not one to put on a page
                // promising two hours.
                const until = p.conciergePausedUntil ? new Date(p.conciergePausedUntil) : null;
                return !until || until <= new Date();
            })
            .map((p) => ({
                name: p.businessName,
                tier: p.conciergeTier ?? null,
                logoUrl: p.logoUrl || null,
            }));
    }

    /**
     * The mark set for a chain, or null.
     *
     * Read from platform settings rather than held per store, because a
     * storefront exists per zip and a chain's sign does not change between
     * them. A store that needs its own sign overrides it on its own row.
     */
    async chainLogo(slug: string | null | undefined): Promise<string | null> {
        if (!slug) return null;
        const map = await this.chainLogoMap();
        const url = map[slug];
        return typeof url === "string" && url.trim() ? url.trim() : null;
    }

    /**
     * Every chain's mark, as the admin sees them.
     *
     * Never throws. This is decoration on a page whose job is to say
     * whether we deliver to a zip, and a settings read that fails must not
     * turn that answer into a 500.
     */
    async chainLogoMap(): Promise<Record<string, string>> {
        try {
            const rows = await this.settingsRepo.find();
            const global = rows.find((r) => r.country === CONTACT_SETTINGS_COUNTRY);
            const own = global?.conciergeChainLogos || {};
            if (Object.keys(own).length > 0) return own;
            // Nothing on the global row, so show whatever an earlier version
            // scattered across the per-country rows rather than an empty
            // page. Read only: the next save gathers them for good.
            return gatherLogos(rows.filter((r) => r !== global));
        } catch (e) {
            log.warn("Could not read chain logos", { error: (e as Error).message });
            return {};
        }
    }

    /**
     * Pull marks saved onto the wrong settings row back onto the global one.
     *
     * platform_settings holds a row per country, and the first version of
     * this read and wrote whichever row the database happened to return
     * first. Every save landed on a different country and every read showed
     * a different answer, so after a dozen logos the page looked wiped. The
     * marks were never lost, only scattered; this gathers them.
     *
     * A value already on the global row wins, because that row is the only
     * one written to now and is therefore the newest. Among the strays the
     * more recently touched row wins. Each stray is then emptied, so this
     * costs nothing once it has run.
     */
    private async gatherStrayChainLogos(target: PlatformSettings): Promise<number> {
        const rows = await this.settingsRepo.find();
        const strays = rows.filter(
            (r) => r.id !== target.id && Object.keys(r.conciergeChainLogos || {}).length > 0,
        );
        if (strays.length === 0) return 0;

        const gathered = gatherLogos(strays);
        for (const stray of strays) stray.conciergeChainLogos = {};
        // The global row's own entries are newer than anything being gathered.
        target.conciergeChainLogos = { ...gathered, ...(target.conciergeChainLogos || {}) };
        await this.settingsRepo.save(strays);
        log.warn("Gathered chain logos from settings rows they should never have been on", {
            rows: strays.length,
            marks: Object.keys(gathered).length,
        });
        return Object.keys(gathered).length;
    }

    /**
     * Set or clear a chain's mark, and carry it to its storefronts.
     *
     * Both halves in one call on purpose: a mark saved in settings that
     * never reaches the shops is a setting that looks applied and is not,
     * and that is the kind of thing nobody notices for a month.
     */
    async setChainLogo(slug: string, url: string | null): Promise<{
        chainSlug: string;
        logoUrl: string | null;
        storesUpdated: number;
    }> {
        if (!chainBySlug(slug)) throw new Error(`Unknown concierge chain: ${slug}`);

        // The global row, by name. Never "whichever row comes back first":
        // there is one per country and that is what scattered the marks.
        const settings = await this.settingsRepo.findOne({
            where: { country: CONTACT_SETTINGS_COUNTRY },
        });
        if (!settings) throw new Error("Platform settings are not set up yet");
        await this.gatherStrayChainLogos(settings);

        const map = { ...(settings.conciergeChainLogos || {}) };
        const previous = typeof map[slug] === "string" ? map[slug] : null;
        if (url) map[slug] = url;
        else delete map[slug];

        settings.conciergeChainLogos = map;
        await this.settingsRepo.save(settings);

        const storesUpdated = await this.applyChainLogo(slug, url, previous);
        return { chainSlug: slug, logoUrl: url, storesUpdated };
    }

    /** One storefront's own sign, which beats its chain's. */
    async setStoreLogo(merchantId: string, url: string | null): Promise<MerchantProfile> {
        const store = await this.merchantProfileRepo.findOne({ where: { userId: merchantId } });
        if (!store) throw new Error("Store not found");
        // Cleared means "go back to the chain's", not "show nothing": a
        // storefront with no sign at all is the thing we are fixing.
        store.logoUrl = url ?? (await this.chainLogo(store.conciergeChainSlug));
        await this.merchantProfileRepo.save(store);
        return store;
    }

    /**
     * Put a chain's new mark on every storefront of that chain.
     *
     * Resolving the fallback on every read would mean loading settings on
     * every product query, so the resolved value lives on the row and this
     * is what keeps it true when an admin changes it. Only rows still
     * carrying the OLD chain mark are touched: a storefront given its own
     * sign by hand keeps it.
     */
    async applyChainLogo(slug: string, url: string | null, previous: string | null): Promise<number> {
        const stores = await this.merchantProfileRepo.find({
            where: { conciergeChainSlug: slug },
        });
        let changed = 0;
        for (const store of stores) {
            const isDefault = !store.logoUrl || store.logoUrl === previous;
            if (!isDefault) continue;
            store.logoUrl = url;
            await this.merchantProfileRepo.save(store);
            changed++;
        }
        return changed;
    }

    /**
     * Every item picture the desk has set.
     *
     * Same global row as the chain marks, and never throws: a picture is
     * decoration, and a settings read that fails must not take an import or
     * a shelf down with it.
     */
    async itemImageMap(): Promise<Record<string, string>> {
        try {
            const row = await this.settingsRepo.findOne({
                where: { country: CONTACT_SETTINGS_COUNTRY },
            });
            return row?.conciergeItemImages || {};
        } catch (e) {
            log.warn("Could not read item pictures", { error: (e as Error).message });
            return {};
        }
    }

    /**
     * The picture for one item at one chain.
     *
     * The chain's own entry wins; "*" is the fallback, for something every
     * shop sells under the same name. Both are looked up on the same
     * normalised key, so "Big Mac®" and "BIG MAC" find the same photo.
     */
    static pickItemImage(
        map: Record<string, string>,
        chainSlug: string | null | undefined,
        name: string,
    ): string | null {
        const own = map[chainItemKey(chainSlug, name)];
        if (typeof own === "string" && own.trim()) return own.trim();
        const any = map[chainItemKey(null, name)];
        return typeof any === "string" && any.trim() ? any.trim() : null;
    }

    async itemImage(chainSlug: string | null | undefined, name: string): Promise<string | null> {
        return ConciergeService.pickItemImage(await this.itemImageMap(), chainSlug, name);
    }

    /**
     * Set or clear one item's picture.
     *
     * Pass no chain for a picture every shop may use. Clearing removes the
     * entry rather than storing a blank, so the map stays a list of answers.
     */
    async setItemImage(
        chainSlug: string | null,
        name: string,
        url: string | null,
    ): Promise<{ key: string; url: string | null; entries: number }> {
        const key = itemImageKey(name);
        if (!key) throw new Error("An item name is required");
        if (chainSlug && !chainBySlug(chainSlug)) {
            throw new Error(`Unknown concierge chain: ${chainSlug}`);
        }
        const row = await this.settingsRepo.findOne({
            where: { country: CONTACT_SETTINGS_COUNTRY },
        });
        if (!row) throw new Error("Platform settings are not set up yet");

        const map = { ...(row.conciergeItemImages || {}) };
        const full = chainItemKey(chainSlug, name);
        if (url) map[full] = url;
        else delete map[full];
        row.conciergeItemImages = map;
        await this.settingsRepo.save(row);
        return { key: full, url, entries: Object.keys(map).length };
    }

    /**
     * Add several pictures at once, without overwriting an answer already given.
     *
     * One settings write for the whole batch. The harvest pass below finds
     * hundreds of pictures in a single sweep, and saving the row once per
     * picture would be hundreds of writes to the same JSON column, each one
     * racing the last.
     */
    async addItemImages(additions: Record<string, string>): Promise<{ added: number; entries: number }> {
        const keys = Object.keys(additions);
        if (keys.length === 0) {
            const map = await this.itemImageMap();
            return { added: 0, entries: Object.keys(map).length };
        }
        const row = await this.settingsRepo.findOne({
            where: { country: CONTACT_SETTINGS_COUNTRY },
        });
        if (!row) throw new Error("Platform settings are not set up yet");

        const map = { ...(row.conciergeItemImages || {}) };
        let added = 0;
        for (const key of keys) {
            // Never overwrite: a picture the desk chose by hand beats one
            // scraped off a shelf, and this pass must stay safe to repeat.
            if (map[key]) continue;
            const url = additions[key];
            if (typeof url !== "string" || !/^https?:\/\//i.test(url.trim())) continue;
            map[key] = url.trim();
            added++;
        }
        if (added > 0) {
            row.conciergeItemImages = map;
            await this.settingsRepo.save(row);
        }
        return { added, entries: Object.keys(map).length };
    }

    /**
     * The service areas in force, as the desk set them.
     *
     * Cached briefly because this is read on every product list, and the
     * answer changes only when somebody presses Save on the admin page. The
     * TTL is short enough that nobody waits for it and long enough that a
     * busy shelf does not read settings a hundred times a second. Empty
     * means the five cities in config: an accidental clear must not close
     * the map.
     */
    private areaCache: { at: number; areas: ReadonlyArray<LaunchArea> } | null = null;

    async serviceAreas(): Promise<ReadonlyArray<LaunchArea>> {
        const fresh = this.areaCache && Date.now() - this.areaCache.at < 30_000;
        if (fresh) return this.areaCache!.areas;
        let areas: ReadonlyArray<LaunchArea> = LAUNCH_AREAS;
        try {
            const row = await this.settingsRepo.findOne({
                where: { country: CONTACT_SETTINGS_COUNTRY },
            });
            const stored = cleanServiceAreas(row?.conciergeServiceAreas);
            if (stored.length > 0) areas = stored;
        } catch (e) {
            log.warn("Could not read service areas, using the ones in config", {
                error: (e as Error).message,
            });
        }
        this.areaCache = { at: Date.now(), areas };
        return areas;
    }

    /** Replace the service areas. Clearing them restores the ones in config. */
    async setServiceAreas(raw: unknown): Promise<ReadonlyArray<LaunchArea>> {
        const row = await this.settingsRepo.findOne({
            where: { country: CONTACT_SETTINGS_COUNTRY },
        });
        if (!row) throw new Error("Platform settings are not set up yet");
        row.conciergeServiceAreas = cleanServiceAreas(raw);
        await this.settingsRepo.save(row);
        this.areaCache = null;
        log.info("Service areas updated", { areas: row.conciergeServiceAreas.length });
        return this.serviceAreas();
    }

    /**
     * The storefronts a shopper at `zip` can be shown, with their marks.
     *
     * The app used to build this list out of whatever products came back,
     * which meant a store with nothing matching the current filter simply
     * vanished, and a store whose products had no pictures showed a grey
     * box where its sign should be. Asking for the shops directly is both
     * correct and one query instead of a scan over every product.
     */
    async storesNearZip(zip: string, tier?: ConciergeTier | null): Promise<Array<{
        id: string;
        name: string;
        logoUrl: string | null;
        tier: ConciergeTier | null;
        zip: string | null;
        leadMinutes: number;
    }>> {
        const rule = nearbyZipRule(zip, await this.serviceAreas());
        if (!rule) return [];

        const qb = this.merchantProfileRepo
            .createQueryBuilder("p")
            .where("p.fulfillmentType = :type", { type: FulfillmentType.CONCIERGE_PICKUP })
            .andWhere("p.conciergeChainSlug IS NOT NULL")
            .andWhere("(p.storeZipCode IN (:...zips) OR LEFT(p.storeZipCode, 3) = :prefix)", {
                zips: rule.zips,
                prefix: rule.prefix,
            })
            .orderBy("p.businessName", "ASC");

        if (tier) qb.andWhere("p.conciergeTier = :tier", { tier });

        const now = new Date();
        return (await qb.getMany())
            .filter((p) => !p.conciergePausedUntil || new Date(p.conciergePausedUntil) <= now)
            .map((p) => ({
                id: p.userId,
                name: p.businessName,
                logoUrl: p.logoUrl || null,
                tier: p.conciergeTier ?? null,
                zip: p.storeZipCode ?? null,
                leadMinutes: p.conciergePrepMinutes
                    ?? (p.conciergeTier ? TIER_LEAD_MINUTES[p.conciergeTier] : 60),
            }));
    }

    /** Jobs where a driver is waiting to be checked in with the store. */
    async awaitingCheckIn(): Promise<Order[]> {
        return this.orderRepo.find({
            where: {
                status: OrderStatus.DRIVER_ASSIGNED,
                conciergeArrivedAt: Not(IsNull()),
                conciergeCheckedInAt: IsNull(),
            },
            relations: { customer: { buyerProfile: true }, merchant: { merchantProfile: true } },
            order: { conciergeArrivedAt: "ASC" },
        });
    }

    /** The desk told the store the driver is here. */
    async markCheckedIn(orderId: string, adminId: string | null): Promise<Order> {
        const order = await this.orderRepo.findOne({ where: { id: orderId } });
        if (!order) throw new Error("Order not found");
        if (!order.storeZipCode) throw new Error("Order is not a concierge pickup");
        if (!order.conciergeArrivedAt) {
            throw new Error("The driver has not said they are at the store yet");
        }
        if (order.conciergeCheckedInAt) return order;

        order.conciergeCheckedInAt = new Date();
        const saved = await this.orderRepo.save(order);
        await this.record(
            saved,
            saved.status,
            saved.status,
            adminId,
            order.conciergeStallNumber
                ? `Checked in with the store, bay ${order.conciergeStallNumber}`
                : "Checked in with the store",
        );
        // The driver is sitting in a car park waiting to hear this, so it is
        // pushed rather than left for them to notice.
        if (order.driverId) {
            await this.notifications.notify(
                order.driverId,
                NotificationType.ORDER_READY,
                "Checked in with the store",
                order.conciergeStallNumber
                    ? `The store knows you are in bay ${order.conciergeStallNumber}. They are bringing it out.`
                    : "The store knows you are there. They are bringing it out.",
                { orderId: order.id, orderNumber: order.orderNumber },
            );
        }
        return saved;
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
            handoffType?: PickupHandoffType | null;
            storeZipCode?: string | null;
            storeAddress?: string | null;
            /** What the till actually charged us, if it is known yet. */
            storeTotalPaid?: number | null;
            /** Estimated ready time the store gave, ISO-8601. */
            estimatedReadyAt?: string | null;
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
        // The point of the hold: nobody spends our money at a till on a large
        // first order until somebody has confirmed it is a real customer.
        if (order.conciergeVerificationRequired && !order.conciergeVerifiedAt) {
            throw new Error(
                "Verify this customer before buying: it is their first order and a large one",
            );
        }

        const previous = order.status;
        order.conciergeConfirmationCode = details.confirmationCode.trim();
        order.conciergePickupName = details.pickupName.trim();
        order.conciergePickupInstructions = details.pickupInstructions?.trim() || null;
        if (details.handoffType !== undefined && details.handoffType !== null) {
            if (!Object.values(PickupHandoffType).includes(details.handoffType)) {
                throw new Error(
                    `handoffType must be one of: ${Object.values(PickupHandoffType).join(", ")}`,
                );
            }
            order.conciergeHandoffType = details.handoffType;
        }
        if (details.storeZipCode) order.storeZipCode = details.storeZipCode.trim();
        if (details.storeAddress) order.storeAddress = details.storeAddress.trim();
        // What the till charged us. Recorded per order rather than only in a
        // monthly total, because this is the number that says whether the
        // markup on a scraped shelf price is actually holding.
        if (details.storeTotalPaid !== undefined && details.storeTotalPaid !== null) {
            const paid = Number(details.storeTotalPaid);
            if (!Number.isFinite(paid) || paid < 0) {
                throw new Error("The store total has to be a number");
            }
            order.conciergeStoreTotalPaid = Math.round(paid * 100) / 100;
        }
        if (details.estimatedReadyAt) {
            const readyAt = new Date(details.estimatedReadyAt);
            if (Number.isNaN(readyAt.getTime())) {
                throw new Error("The estimated ready time is not a valid date");
            }
            order.conciergeEstimatedReadyAt = readyAt;
        }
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
     * Correct the pickup facts after the order was placed.
     *
     * markOrdered takes these once, at the moment the desk buys the basket,
     * and then refuses to run again. That is right for the status change and
     * wrong for the facts: a confirmation number is read off someone else's
     * screen and mistyped, a store rings back with a different bay, and the
     * only repair was a direct write to the database. A driver standing at a
     * counter with the wrong number collects nothing.
     *
     * Allowed while the order is ours to fix: placed with the store, or
     * released but not yet collected. Once a driver has the bag the facts
     * are history and editing them would rewrite what happened.
     */
    async updatePickupDetails(
        orderId: string,
        details: {
            confirmationCode?: string | null;
            pickupName?: string | null;
            pickupInstructions?: string | null;
            handoffType?: PickupHandoffType | null;
            storeZipCode?: string | null;
            storeAddress?: string | null;
            storeTotalPaid?: number | null;
            estimatedReadyAt?: string | null;
        },
        adminId: string | null,
    ): Promise<Order> {
        const order = await this.orderRepo.findOne({ where: { id: orderId } });
        if (!order) throw new Error("Order not found");

        const editable: OrderStatus[] = [
            OrderStatus.PENDING_CONCIERGE,
            OrderStatus.ORDERED_AWAITING_PREP,
            OrderStatus.READY_FOR_DELIVERY,
            OrderStatus.DRIVER_ASSIGNED,
        ];
        if (!editable.includes(order.status)) {
            throw new Error(
                `This order is ${order.status}. Pickup details can only be changed before it is collected.`,
            );
        }

        const changed: string[] = [];
        const text = (v: string | null | undefined) =>
            typeof v === "string" ? v.trim() : undefined;

        const code = text(details.confirmationCode);
        if (code !== undefined) {
            if (!code) throw new Error("A store confirmation number is required");
            if (code !== order.conciergeConfirmationCode) changed.push("confirmation number");
            order.conciergeConfirmationCode = code;
        }
        const name = text(details.pickupName);
        if (name !== undefined) {
            if (!name) throw new Error("A pickup name is required");
            if (name !== order.conciergePickupName) changed.push("pickup name");
            order.conciergePickupName = name;
        }
        const instructions = text(details.pickupInstructions);
        if (instructions !== undefined) {
            order.conciergePickupInstructions = instructions || null;
            changed.push("instructions");
        }
        if (details.handoffType !== undefined && details.handoffType !== null) {
            if (!Object.values(PickupHandoffType).includes(details.handoffType)) {
                throw new Error(
                    `handoffType must be one of: ${Object.values(PickupHandoffType).join(", ")}`,
                );
            }
            if (details.handoffType !== order.conciergeHandoffType) changed.push("handover");
            order.conciergeHandoffType = details.handoffType;
        }
        const zip = text(details.storeZipCode);
        if (zip) {
            // Dispatch matches drivers on this, so moving it after release
            // moves which drivers can see the job. Allowed, because the
            // alternative is a job offered in the wrong town.
            if (zip !== order.storeZipCode) changed.push("store zip");
            order.storeZipCode = zip;
        }
        const address = text(details.storeAddress);
        if (address !== undefined) {
            order.storeAddress = address || null;
            changed.push("store address");
        }
        if (details.storeTotalPaid !== undefined && details.storeTotalPaid !== null) {
            const paid = Number(details.storeTotalPaid);
            if (!Number.isFinite(paid) || paid < 0) {
                throw new Error("The store total has to be a number");
            }
            order.conciergeStoreTotalPaid = Math.round(paid * 100) / 100;
            changed.push("store total");
        }
        if (details.estimatedReadyAt !== undefined) {
            if (details.estimatedReadyAt) {
                const readyAt = new Date(details.estimatedReadyAt);
                if (Number.isNaN(readyAt.getTime())) {
                    throw new Error("The estimated ready time is not a valid date");
                }
                order.conciergeEstimatedReadyAt = readyAt;
            } else {
                order.conciergeEstimatedReadyAt = null;
            }
            changed.push("ready time");
        }

        const saved = await this.orderRepo.save(order);
        // Same status in and out: this records WHAT was corrected, which is
        // the only trace of a mistyped number ever having existed.
        await this.record(
            saved,
            saved.status,
            saved.status,
            adminId,
            changed.length ? `Pickup details corrected: ${changed.join(", ")}` : "Pickup details saved",
        );
        log.info("Concierge pickup details updated", { orderId, changed });
        return saved;
    }

    /**
     * Every concierge order, whatever state it is in.
     *
     * The two queue columns only hold the two states the desk acts on, so
     * the moment an order is released it vanishes from the screen. That is
     * most of the day's work gone: nobody could see whether the thing they
     * released ten minutes ago has a driver, or was delivered, or failed.
     */
    async recentOrders(opts: { status?: OrderStatus | null; limit?: number } = {}): Promise<Order[]> {
        const limit = Math.min(Math.max(Number(opts.limit) || 40, 1), 200);
        // A concierge order is one bought from a store rather than sold by a
        // merchant, and the store zip is what every one of them carries.
        const where: Record<string, unknown> = { storeZipCode: Not(IsNull()) };
        if (opts.status) where.status = opts.status;
        return this.orderRepo.find({
            where,
            relations: {
                customer: { buyerProfile: true },
                driver: { driverProfile: true, buyerProfile: true },
                merchant: { merchantProfile: true },
            },
            order: { createdAt: "DESC" },
            take: limit,
        });
    }

    // ── Store accounts ──────────────────────────────────────────────

    /**
     * The accounts for a chain, least used first.
     *
     * Order matters: it is the rotation. Whoever is buying takes the one at
     * the top, which is how no single login ends up carrying a chain's whole
     * volume and getting closed.
     */
    async storeAccounts(chainSlug?: string): Promise<ConciergeStoreAccount[]> {
        return this.storeAccountRepo.find({
            where: chainSlug ? { chainSlug } : {},
            order: { isActive: "DESC", useCount: "ASC", createdAt: "ASC" },
        });
    }

    async addStoreAccount(input: {
        chainSlug: string;
        label: string;
        note?: string | null;
    }): Promise<ConciergeStoreAccount> {
        const chain = chainBySlug(input.chainSlug);
        if (!chain) throw new Error(`Unknown concierge chain: ${input.chainSlug}`);
        const label = input.label?.trim();
        if (!label) throw new Error("A label is required, so the team knows which account this is");
        // Said out loud because the obvious next thought is to paste one in.
        if (/password|passwd|pwd\s*[:=]/i.test(`${label} ${input.note ?? ""}`)) {
            throw new Error("Do not put a password here. Record which account it is, not how to log in.");
        }

        const account = this.storeAccountRepo.create({
            chainSlug: chain.slug,
            label,
            note: input.note?.trim() || null,
        });
        const saved = await this.storeAccountRepo.save(account);
        log.info("Concierge store account added", { chain: chain.slug, id: saved.id });
        return saved;
    }

    /** Count a use, which is what moves it down the rotation. */
    async useStoreAccount(id: string): Promise<ConciergeStoreAccount> {
        const account = await this.storeAccountRepo.findOne({ where: { id } });
        if (!account) throw new Error("Store account not found");
        account.useCount += 1;
        account.lastUsedAt = new Date();
        return this.storeAccountRepo.save(account);
    }

    /** A chain locked it out, or it came back. */
    async setStoreAccountActive(
        id: string,
        isActive: boolean,
        reason: string | null,
    ): Promise<ConciergeStoreAccount> {
        const account = await this.storeAccountRepo.findOne({ where: { id } });
        if (!account) throw new Error("Store account not found");
        account.isActive = isActive;
        account.disabledReason = isActive ? null : reason?.trim() || null;
        const saved = await this.storeAccountRepo.save(account);
        log.warn(isActive ? "Concierge store account restored" : "Concierge store account disabled", {
            id, chain: account.chainSlug, reason: account.disabledReason,
        });
        return saved;
    }

    /**
     * Somebody confirmed a large first order is real.
     *
     * The method goes on the record because "we checked" is not an audit
     * trail, and the question that gets asked after a chargeback is which
     * check was done.
     */
    async verifyCustomer(
        orderId: string,
        method: ConciergeVerificationMethod,
        adminId: string | null,
    ): Promise<Order> {
        const order = await this.orderRepo.findOne({ where: { id: orderId } });
        if (!order) throw new Error("Order not found");
        if (!order.conciergeVerificationRequired) {
            throw new Error("This order was never held for verification");
        }
        if (!Object.values(ConciergeVerificationMethod).includes(method)) {
            throw new Error(
                `method must be one of: ${Object.values(ConciergeVerificationMethod).join(", ")}`,
            );
        }

        order.conciergeVerifiedAt = new Date();
        order.conciergeVerifiedBy = adminId;
        order.conciergeVerificationMethod = method;
        const saved = await this.orderRepo.save(order);
        await this.record(saved, saved.status, saved.status, adminId, `Customer verified by ${method}`);
        log.info("Concierge customer verified", { orderId, method, adminId });
        return saved;
    }

    /**
     * The desk's own note on an order.
     *
     * Saved on its own rather than folded into the pickup dialog, because the
     * thing worth writing down usually turns up after that dialog has been
     * closed: the store rang back, the first card bounced, the second login
     * was the one that worked.
     */
    async setStaffNote(
        orderId: string,
        note: string | null,
        adminId: string | null,
    ): Promise<Order> {
        const order = await this.orderRepo.findOne({ where: { id: orderId } });
        if (!order) throw new Error("Order not found");
        if (!order.storeZipCode && !order.deliveryWindowStart) {
            throw new Error("Order is not a concierge pickup");
        }

        order.conciergeStaffNote = note?.trim() || null;
        const saved = await this.orderRepo.save(order);
        log.info("Concierge staff note saved", { orderId, adminId, cleared: !order.conciergeStaffNote });
        return saved;
    }

    /**
     * Refund part of an order without cancelling it.
     *
     * The store had two of the five things, the customer said refund rather
     * than substitute, and they are owed the difference. The order carries on
     * to a driver, which is why this cannot be the full refund path: that one
     * sets the status and stops everything.
     *
     * Credited to the wallet rather than reversed on the card, same as every
     * other refund here, because the card charge has already settled and a
     * partial reversal is not something the gateway offers us.
     */
    async refundPart(
        orderId: string,
        amount: number,
        reason: string,
        adminId: string | null,
    ): Promise<{ order: Order; refundedSoFar: number }> {
        const order = await this.orderRepo.findOne({ where: { id: orderId } });
        if (!order) throw new Error("Order not found");
        if (!order.storeZipCode) throw new Error("Order is not a concierge pickup");

        const value = Math.round(Number(amount) * 100) / 100;
        if (!Number.isFinite(value) || value <= 0) {
            throw new Error("A refund amount is required");
        }

        const alreadyRefunded = Number(order.partialRefundTotal || 0);
        const total = Number(order.totalAmount);
        if (alreadyRefunded + value > total) {
            throw new Error(
                `That is more than the order is worth. ${(total - alreadyRefunded).toFixed(2)} left to refund.`,
            );
        }
        if (!reason?.trim()) {
            throw new Error("Say what is being refunded");
        }

        order.partialRefundTotal = Math.round((alreadyRefunded + value) * 100) / 100;
        const saved = await this.orderRepo.save(order);

        await this.walletService.credit(
            order.customerId,
            value,
            `Refund: Order #${order.orderNumber}`,
            {
                orderId: order.id,
                orderNumber: order.orderNumber,
                type: "partial_refund",
                refundedBy: adminId,
                reason: reason.trim(),
            },
        );

        await this.record(
            saved,
            saved.status,
            saved.status,
            adminId,
            `Partial refund ${value.toFixed(2)}: ${reason.trim()}`,
        );

        await this.notifications.notify(
            order.customerId,
            NotificationType.ORDER_CANCELLED,
            "Part of your order was refunded",
            `${formatCurrency(value, order.currency)} has gone back to your wallet for order #${order.orderNumber}. ${reason.trim()}`,
            { orderId, orderNumber: order.orderNumber, amount: value },
        );

        log.info("Concierge partial refund", {
            orderId, amount: value, refundedSoFar: order.partialRefundTotal,
        });
        return { order: saved, refundedSoFar: Number(order.partialRefundTotal) };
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
        // Without this the driver knows the code but not where to stand, and
        // a curbside bay, a shelf and a drive-thru lane are three different
        // errands. The brief makes it required before dispatch for that
        // reason, so it is a hard stop like the others.
        if (!order.conciergeHandoffType) {
            throw new Error("Choose how the order is handed over before dispatching");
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
