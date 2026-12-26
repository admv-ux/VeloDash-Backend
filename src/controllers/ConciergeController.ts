import { Response } from "express";
import { AuthRequest } from "../middleware/role-middleware";
import { conciergeService, cleanServiceAreas } from "../services/concierge-service";
import { catalogueImportService } from "../services/catalogue-import-service";
import { fetchCatalogueRows, CatalogueSourceError } from "../services/catalogue-source";
import { assertPicture } from "../services/image-probe";
import { createServiceLogger } from "../utils/logger";
import { OrderStatus } from "../models/order";
import { MAX_DISPATCH_BOOST } from "../services/concierge-service";
import {
    hasTemperatureSensitiveItems,
    minutesUntilPlaceHotOrder,
    HOT_FOOD_PLACE_BEFORE_MINUTES,
} from "../config/temperature-sensitive";
import {
    CONCIERGE_CHAINS,
    ConciergeTier,
    TIER_LEAD_MINUTES,
    LAUNCH_AREAS,
    chainBySlug,
} from "../config/concierge-chains";

const log = createServiceLogger("ConciergeController");

/**
 * The states a concierge order actually passes through, in order.
 *
 * Offered to the dashboard as the filter list rather than the whole
 * OrderStatus enum: half of that enum belongs to merchant-sold orders and
 * would only ever return nothing here.
 */
const CONCIERGE_ORDER_STATUSES = [
    OrderStatus.AWAITING_PAYMENT,
    OrderStatus.PENDING_CONCIERGE,
    OrderStatus.ORDERED_AWAITING_PREP,
    OrderStatus.READY_FOR_DELIVERY,
    OrderStatus.DRIVER_ASSIGNED,
    OrderStatus.PICKED_UP,
    OrderStatus.IN_TRANSIT,
    OrderStatus.DELIVERED,
    OrderStatus.COMPLETED,
    OrderStatus.CANCELLED,
    OrderStatus.REFUNDED,
];

/**
 * One order as the operations desk needs to see it.
 *
 * Shared by the queue and the unclaimed list so the two cards can never drift
 * apart, which is what happened the last time each built its own payload.
 */
function card(o: any) {
    return {
        id: o.id,
        orderNumber: o.orderNumber,
        status: o.status,
        createdAt: o.createdAt,
        currency: o.currency,
        totalAmount: Number(o.totalAmount),
        items: o.items,
        // The name lives on the buyer profile. User has no firstName or
        // lastName column at all, so the old `${firstName} ${lastName}` read
        // as an empty string on every card the desk has ever seen, and the
        // line simply never rendered.
        customerName: o.customer?.buyerProfile?.fullName?.trim() || null,
        customerPhone: o.customer?.phoneNumber ?? null,
        storeName: o.merchant?.merchantProfile?.businessName ?? null,
        merchantId: o.merchantId,
        deliveryAddress: o.deliveryAddress,
        deliveryWindowStart: o.deliveryWindowStart,
        deliveryWindowEnd: o.deliveryWindowEnd,
        storeZipCode: o.storeZipCode,
        storeAddress: o.storeAddress,
        conciergeConfirmationCode: o.conciergeConfirmationCode,
        conciergePickupName: o.conciergePickupName,
        conciergePickupInstructions: o.conciergePickupInstructions,
        conciergeHandoffType: o.conciergeHandoffType,
        conciergeOrderedAt: o.conciergeOrderedAt,
        conciergeEstimatedReadyAt: o.conciergeEstimatedReadyAt,
        conciergeStoreTotalPaid:
            o.conciergeStoreTotalPaid === null ? null : Number(o.conciergeStoreTotalPaid),
        partialRefundTotal: Number(o.partialRefundTotal || 0),
        conciergeStaffNote: o.conciergeStaffNote,
        conciergeVerificationRequired: !!o.conciergeVerificationRequired,
        conciergeVerifiedAt: o.conciergeVerifiedAt,
        conciergeVerificationMethod: o.conciergeVerificationMethod,
        // Hot food and anything frozen cannot sit in a boot. Worked out from
        // the shelf each item came from, so the desk sees it on the card.
        hasTemperatureSensitive: hasTemperatureSensitiveItems(o),
        // Fast food bought an hour early arrives cold, so the desk is told to
        // wait rather than left to work it out from the window.
        holdForMinutes:
            o.merchant?.merchantProfile?.conciergeTier === ConciergeTier.FAST_FOOD
                ? minutesUntilPlaceHotOrder(o.deliveryWindowStart)
                : null,
        substitutionPreference: o.substitutionPreference,
        substitutionNote: o.substitutionNote,
        conciergeUnclaimedAlertAt: o.conciergeUnclaimedAlertAt,
        conciergeDispatchBoostedAt: o.conciergeDispatchBoostedAt,
        conciergeDispatchBoost: Number(o.conciergeDispatchBoost || 0),
        conciergeArrivedAt: o.conciergeArrivedAt,
        conciergeStallNumber: o.conciergeStallNumber,
        conciergeCheckedInAt: o.conciergeCheckedInAt,
        conciergeStoreDelayReportedAt: o.conciergeStoreDelayReportedAt,
        conciergeStoreDelayNote: o.conciergeStoreDelayNote,
        readyAt: o.readyAt,
        // Which shelf this store sits on, so the queue can be filtered and
        // badged without a second call per card.
        conciergeTier: o.merchant?.merchantProfile?.conciergeTier ?? null,
        // So the card can name which of the chain's logins to buy on.
        conciergeChainSlug: o.merchant?.merchantProfile?.conciergeChainSlug ?? null,
    };
}

/**
 * The operations desk for concierge pickups.
 *
 * Three calls, matching what someone actually does: see what is waiting,
 * record what the store gave us when we bought it, and release the job to
 * drivers when the store says it is packed.
 */
export class ConciergeController {
    /** Everything waiting on us, oldest first. */
    getQueue = async (_req: AuthRequest, res: Response) => {
        try {
            const orders = await conciergeService.queue();
            // Sent with the queue rather than fetched separately: it is read
            // on every single order the desk places, and never on its own.
            const contact = await conciergeService.contact();
            // Released jobs no driver has taken. On the same call because the
            // desk watches one screen, and an unclaimed job is the most urgent
            // thing on it.
            const unclaimed = await conciergeService.unclaimed();
            // And the ones where a driver is standing at a counter with
            // nothing on it. Same screen, same reason.
            const storeDelays = await conciergeService.storeDelays();
            // And the ones sitting in a numbered bay waiting for us to tell
            // the store they are there, which only we can do.
            const awaitingCheckIn = await conciergeService.awaitingCheckIn();
            return res.json({
                contact,
                orders: orders.map(card),
                unclaimed: unclaimed.map(card),
                storeDelays: storeDelays.map(card),
                awaitingCheckIn: awaitingCheckIn.map(card),
                maxDispatchBoost: MAX_DISPATCH_BOOST,
                hotFoodPlaceBeforeMinutes: HOT_FOOD_PLACE_BEFORE_MINUTES,
                total: orders.length,
            });
        } catch (error) {
            log.error("Error loading concierge queue", { error: (error as Error).message });
            return res.status(500).json({ message: "Internal server error" });
        }
    };

    /**
     * Stop a branch taking orders, or let it start again.
     *
     * For a public holiday, a chain that has stopped doing pickup, or a zip
     * we have nobody in this week. Paused, the store offers no windows at
     * all, which is the only honest thing to show.
     */
    setPause = async (req: AuthRequest, res: Response) => {
        try {
            const raw = req.body.until;
            const until = raw ? new Date(raw) : null;
            if (raw && Number.isNaN(until!.getTime())) {
                return res.status(400).json({ message: "A valid pause date is required" });
            }
            const profile = await conciergeService.setPause(
                req.params.id,
                until,
                typeof req.body.reason === "string" ? req.body.reason : null,
            );
            return res.json({
                message: until ? "Store paused" : "Store taking orders again",
                pausedUntil: profile.conciergePausedUntil,
                pauseReason: profile.conciergePauseReason,
            });
        } catch (error) {
            const message = (error as Error).message;
            if (message.includes("not found") || message.includes("not a concierge") || message.includes("required")) {
                return res.status(400).json({ message });
            }
            log.error("Error pausing a concierge store", { error: message });
            return res.status(500).json({ message: "Internal server error" });
        }
    };

    /** We told the store the driver is in the bay. */
    checkIn = async (req: AuthRequest, res: Response) => {
        try {
            const order = await conciergeService.markCheckedIn(
                req.params.id,
                req.user?.id ?? null,
            );
            return res.json({
                message: "The driver has been told",
                checkedInAt: order.conciergeCheckedInAt,
            });
        } catch (error) {
            const message = (error as Error).message;
            if (
                message.includes("not found") ||
                message.includes("not a concierge") ||
                message.includes("has not said")
            ) {
                return res.status(400).json({ message });
            }
            log.error("Error checking a driver in", { error: message });
            return res.status(500).json({ message: "Internal server error" });
        }
    };

    /** Somebody confirmed a large first order is real. */
    verifyCustomer = async (req: AuthRequest, res: Response) => {
        try {
            const order = await conciergeService.verifyCustomer(
                req.params.id,
                req.body.method,
                req.user?.id ?? null,
            );
            return res.json({
                message: "Customer verified. You can buy this order now.",
                verifiedAt: order.conciergeVerifiedAt,
                method: order.conciergeVerificationMethod,
            });
        } catch (error) {
            const message = (error as Error).message;
            if (
                message.includes("not found") ||
                message.includes("never held") ||
                message.includes("method must be")
            ) {
                return res.status(400).json({ message });
            }
            log.error("Error verifying a concierge customer", { error: message });
            return res.status(500).json({ message: "Internal server error" });
        }
    };

    /** The desk's own note, kept off the customer's screen. */
    setStaffNote = async (req: AuthRequest, res: Response) => {
        try {
            const order = await conciergeService.setStaffNote(
                req.params.id,
                typeof req.body.note === "string" ? req.body.note : null,
                req.user?.id ?? null,
            );
            return res.json({ message: "Note saved", note: order.conciergeStaffNote });
        } catch (error) {
            const message = (error as Error).message;
            if (message.includes("not found") || message.includes("not a concierge")) {
                return res.status(400).json({ message });
            }
            log.error("Error saving a concierge staff note", { error: message });
            return res.status(500).json({ message: "Internal server error" });
        }
    };

    /**
     * The store was out of something and the customer wanted a refund rather
     * than a substitute. Gives back part of the money and leaves the rest of
     * the order running.
     */
    refundPart = async (req: AuthRequest, res: Response) => {
        try {
            const result = await conciergeService.refundPart(
                req.params.id,
                Number(req.body.amount),
                typeof req.body.reason === "string" ? req.body.reason : "",
                req.user?.id ?? null,
            );
            return res.json({
                message: "Refunded to the customer's wallet",
                refundedSoFar: result.refundedSoFar,
            });
        } catch (error) {
            const message = (error as Error).message;
            if (
                message.includes("not found") ||
                message.includes("required") ||
                message.includes("more than the order") ||
                message.includes("Say what") ||
                message.includes("not a concierge")
            ) {
                return res.status(400).json({ message });
            }
            log.error("Error refunding part of a concierge order", { error: message });
            return res.status(500).json({ message: "Internal server error" });
        }
    };

    /**
     * Widen the search and raise the pay on a job nobody has taken.
     *
     * The shopping is already bought and packed by this point, so the choice
     * is between paying a little more and refunding the whole order.
     */
    boostDispatch = async (req: AuthRequest, res: Response) => {
        try {
            const order = await conciergeService.boostDispatch(
                req.params.id,
                Number(req.body.amount),
                req.user?.id ?? null,
            );
            return res.json({ message: "Dispatch widened and pay raised", order });
        } catch (error) {
            const message = (error as Error).message;
            if (
                message.includes("not found") ||
                message.includes("required") ||
                message.includes("cannot be more") ||
                message.startsWith("Order is")
            ) {
                return res.status(400).json({ message });
            }
            log.error("Error boosting concierge dispatch", { error: message });
            return res.status(500).json({ message: "Internal server error" });
        }
    };

    /**
     * Change where the store writes to us.
     *
     * Worth its own call rather than a corner of the settings screen: it is
     * read on every order this desk places, and getting it wrong does not
     * fail loudly. Orders simply stop being released, because the "your order
     * is ready" message went somewhere nobody is watching.
     */
    setContact = async (req: AuthRequest, res: Response) => {
        try {
            const contact = await conciergeService.setContact({
                email: req.body.email,
                phone: req.body.phone,
            });
            return res.json({ message: "Contact saved", contact });
        } catch (error) {
            const message = (error as Error).message;
            if (message.includes("required")) return res.status(400).json({ message });
            log.error("Error saving concierge contact", { error: message });
            return res.status(500).json({ message: "Internal server error" });
        }
    };

    /** Step 3: we bought it from the store; here is what they gave us. */
    markOrdered = async (req: AuthRequest, res: Response) => {
        try {
            const order = await conciergeService.markOrdered(
                req.params.id,
                {
                    confirmationCode: req.body.confirmationCode,
                    pickupName: req.body.pickupName,
                    pickupInstructions: req.body.pickupInstructions,
                    handoffType: req.body.handoffType,
                    storeZipCode: req.body.storeZipCode,
                    storeAddress: req.body.storeAddress,
                    storeTotalPaid: req.body.storeTotalPaid,
                    estimatedReadyAt: req.body.estimatedReadyAt,
                },
                req.user?.id ?? null,
            );
            return res.json({ message: "Pickup details saved", order });
        } catch (error) {
            const message = (error as Error).message;
            // These are all things the operator can fix by typing something
            // different, so they are 400s with the reason, not 500s.
            if (
                message.includes("not found") ||
                message.includes("required") ||
                message.startsWith("Order is")
            ) {
                return res.status(400).json({ message });
            }
            log.error("Error recording concierge order", { error: message });
            return res.status(500).json({ message: "Internal server error" });
        }
    };

    /**
     * Correct the pickup facts on an order already placed.
     *
     * Same fields as markOrdered, no status change. The desk types a
     * confirmation number off somebody else's screen, so there has to be a
     * way to fix it that is not a database write.
     */
    updatePickupDetails = async (req: AuthRequest, res: Response) => {
        try {
            const order = await conciergeService.updatePickupDetails(
                req.params.id,
                {
                    confirmationCode: req.body.confirmationCode,
                    pickupName: req.body.pickupName,
                    pickupInstructions: req.body.pickupInstructions,
                    handoffType: req.body.handoffType,
                    storeZipCode: req.body.storeZipCode,
                    storeAddress: req.body.storeAddress,
                    storeTotalPaid: req.body.storeTotalPaid,
                    estimatedReadyAt: req.body.estimatedReadyAt,
                },
                req.user?.id ?? null,
            );
            return res.json({ message: "Pickup details updated", order: card(order) });
        } catch (error) {
            const message = (error as Error).message;
            if (
                message.includes("not found") ||
                message.includes("required") ||
                message.includes("has to be") ||
                message.includes("not a valid") ||
                message.includes("must be one of") ||
                message.includes("can only be changed")
            ) {
                return res.status(400).json({ message });
            }
            log.error("Error updating concierge pickup details", { error: message });
            return res.status(500).json({ message: "Internal server error" });
        }
    };

    /**
     * Every concierge order, whatever state it is in.
     *
     * The queue shows the two states the desk acts on and nothing else, so
     * an order disappears the moment it is released and nobody can see what
     * became of it. This is that missing half of the screen.
     */
    listOrders = async (req: AuthRequest, res: Response) => {
        try {
            const raw = typeof req.query.status === "string" ? req.query.status.trim() : "";
            const status = raw && raw !== "all"
                ? (Object.values(OrderStatus).find((v) => v === raw) ?? null)
                : null;
            if (raw && raw !== "all" && !status) {
                return res.status(400).json({ message: `Unknown status: ${raw}` });
            }
            const orders = await conciergeService.recentOrders({
                status,
                limit: Number(req.query.limit) || 40,
            });
            return res.json({
                orders: orders.map((o: any) => ({
                    ...card(o),
                    driverName: o.driver?.driverProfile?.fullName?.trim()
                        || o.driver?.buyerProfile?.fullName?.trim()
                        || null,
                    driverPhone: o.driver?.phoneNumber ?? null,
                    deliveredAt: o.deliveredAt ?? null,
                    cancellationReason: o.cancellationReason ?? null,
                })),
                total: orders.length,
                statuses: CONCIERGE_ORDER_STATUSES,
            });
        } catch (error) {
            log.error("Error listing concierge orders", { error: (error as Error).message });
            return res.status(500).json({ message: "Internal server error" });
        }
    };

    /** Step 4: the store says it is packed. Opens the job to drivers. */
    markReady = async (req: AuthRequest, res: Response) => {
        try {
            const order = await conciergeService.markReadyForPickup(
                req.params.id,
                req.user?.id ?? null,
            );
            return res.json({
                message: "Released to drivers",
                order: {
                    id: order.id,
                    orderNumber: order.orderNumber,
                    status: order.status,
                    storeZipCode: order.storeZipCode,
                },
            });
        } catch (error) {
            const message = (error as Error).message;
            if (
                message.includes("not found") ||
                message.includes("before dispatching") ||
                message.startsWith("Order is")
            ) {
                return res.status(400).json({ message });
            }
            log.error("Error releasing concierge order", { error: message });
            return res.status(500).json({ message: "Internal server error" });
        }
    };
    /**
     * Import one store's scraped catalogue.
     *
     * Takes an Apify export that has already been normalised to
     * { externalId, name, price, ... }. The shape is deliberately narrow:
     * whatever an actor emits is reshaped outside, so a change at a store's
     * end breaks an import run rather than this endpoint.
     */
    /** The chains we can buy from, for the store-creation dropdown. */
    chains = async (_req: AuthRequest, res: Response) => {
        // The marks ride along with the chains so the admin can see at a
        // glance which of the 73 still have no sign.
        const logos = await conciergeService.chainLogoMap();
        return res.json({
            chains: CONCIERGE_CHAINS.map((c) => ({
                ...c,
                leadMinutes: TIER_LEAD_MINUTES[c.tier],
                logoUrl: logos[c.slug] || null,
            })),
            tiers: Object.values(ConciergeTier),
            launchAreas: LAUNCH_AREAS,
        });
    };

    /**
     * Set or clear a chain's mark, and push it to that chain's storefronts.
     *
     * A storefront that was given its own sign by hand keeps it; only the
     * ones still showing the chain default move.
     */
    setChainLogo = async (req: AuthRequest, res: Response) => {
        try {
            const slug = String(req.params.slug || "").trim();
            if (!slug) return res.status(400).json({ message: "A chain is required" });
            const raw = req.body?.logoUrl;
            const url = typeof raw === "string" && raw.trim() ? raw.trim() : null;
            if (url) {
                // Proved, not assumed. Three of the chain marks on this
                // platform were a Google share link and a logo site's product
                // page: each saved without complaint and each showed a broken
                // image on every storefront of that chain.
                try {
                    await assertPicture(url);
                } catch (e) {
                    return res.status(400).json({ message: (e as Error).message });
                }
            }
            const result = await conciergeService.setChainLogo(slug, url);
            return res.json({
                ...result,
                message: url
                    ? `Logo saved. ${result.storesUpdated} storefront(s) updated.`
                    : `Logo cleared. ${result.storesUpdated} storefront(s) updated.`,
            });
        } catch (error) {
            log.error("Error setting a concierge chain logo", { error: (error as Error).message });
            return res.status(400).json({ message: (error as Error).message });
        }
    };

    /**
     * Make every already-imported shelf browsable.
     *
     * Catalogues brought in before imports registered their own shelves
     * left no category rows behind, so the grocery, food and pharmacy
     * screens resolved to nothing and came back empty with the products
     * sitting right there. Safe to press twice.
     */
    registerShelves = async (_req: AuthRequest, res: Response) => {
        try {
            const result = await catalogueImportService.registerImportedShelves();
            return res.json({
                ...result,
                message: result.added
                    ? `${result.added} shelf/shelves registered out of ${result.shelves} found.`
                    : `Nothing to do: all ${result.shelves} shelf/shelves were already registered.`,
            });
        } catch (error) {
            log.error("Error registering imported shelves", { error: (error as Error).message });
            return res.status(400).json({ message: (error as Error).message });
        }
    };

    /**
     * The item picture library: one photo per item, reused by every branch
     * that sells it.
     *
     * A scraped menu almost never carries a usable photo, and a Big Mac is
     * the same Big Mac in Apopka and in Burbank, so the picture belongs to
     * the item rather than to the storefront.
     */
    getItemImages = async (_req: AuthRequest, res: Response) => {
        try {
            const map = await conciergeService.itemImageMap();
            const items = Object.entries(map).map(([key, url]) => {
                const slash = key.indexOf("/");
                const chainSlug = key.slice(0, slash);
                return {
                    key,
                    chainSlug: chainSlug === "*" ? null : chainSlug,
                    chainName: chainSlug === "*" ? null : chainBySlug(chainSlug)?.name ?? chainSlug,
                    item: key.slice(slash + 1),
                    url,
                };
            });
            items.sort((a, b) => a.item.localeCompare(b.item));
            return res.json({ items, total: items.length });
        } catch (error) {
            log.error("Error reading item pictures", { error: (error as Error).message });
            return res.status(500).json({ message: "Internal server error" });
        }
    };

    setItemImage = async (req: AuthRequest, res: Response) => {
        try {
            const name = String(req.body?.item ?? "").trim();
            if (!name) return res.status(400).json({ message: "item is required" });
            const rawChain = req.body?.chainSlug;
            const chainSlug =
                typeof rawChain === "string" && rawChain.trim() && rawChain !== "*"
                    ? rawChain.trim()
                    : null;
            const rawUrl = req.body?.url;
            const url = typeof rawUrl === "string" && rawUrl.trim() ? rawUrl.trim() : null;
            if (url) {
                try {
                    await assertPicture(url);
                } catch (e) {
                    return res.status(400).json({ message: (e as Error).message });
                }
            }
            const out = await conciergeService.setItemImage(chainSlug, name, url);
            return res.json({
                ...out,
                message: url
                    ? `Saved. Every branch selling "${name}" will use it.`
                    : `Cleared the picture for "${name}".`,
            });
        } catch (error) {
            log.error("Error saving an item picture", { error: (error as Error).message });
            return res.status(400).json({ message: (error as Error).message });
        }
    };

    /**
     * Read the pictures already on the shelves into the library.
     *
     * The quickest way to a library that is worth applying: an import that
     * carried photos for a third of its rows becomes a photo for that third
     * in every other branch of the chain.
     */
    harvestItemImages = async (req: AuthRequest, res: Response) => {
        try {
            const everyChain = req.body?.everyChain === true || req.body?.everyChain === "true";
            const out = await catalogueImportService.harvestItemImages({ everyChain });
            return res.json({
                ...out,
                everyChain,
                message: out.scanned === 0
                    ? "No concierge item has a picture yet, so there was nothing to learn from."
                    : out.learned
                        ? `Learned ${out.learned} picture${out.learned === 1 ? "" : "s"} from ${out.scanned} item${out.scanned === 1 ? "" : "s"}. Press Fill in blanks to spread them.`
                        : `Nothing new: all ${out.scanned} pictures found are already in the library.`,
            });
        } catch (error) {
            log.error("Error learning item pictures", { error: (error as Error).message });
            return res.status(400).json({ message: (error as Error).message });
        }
    };

    /** Fill in the items that are already on a shelf with nothing to show. */
    applyItemImages = async (_req: AuthRequest, res: Response) => {
        try {
            const out = await catalogueImportService.applyItemImages();
            return res.json({
                ...out,
                message: out.entries === 0
                    ? "No pictures in the library yet, so there was nothing to apply."
                    : out.filled
                        ? `${out.filled} of ${out.looked} pictureless items now have one.`
                        : `Nothing matched: none of the ${out.looked} pictureless items is in the library.`,
            });
        } catch (error) {
            log.error("Error applying item pictures", { error: (error as Error).message });
            return res.status(400).json({ message: (error as Error).message });
        }
    };

    /**
     * The patches a driver works, which decide which shops a shopper sees.
     *
     * Editable because the postal service's three-digit prefix is not a map:
     * greater Orlando is 327xx and 328xx, so five restaurants on North
     * Orange Blossom Trail were invisible to a shopper eight miles away in
     * Apopka until these two halves could be named as one place.
     */
    getServiceAreas = async (_req: AuthRequest, res: Response) => {
        try {
            const areas = await conciergeService.serviceAreas();
            return res.json({
                areas,
                // So the page can say whether anybody has set these yet, or
                // whether it is showing the cities we opened with.
                fromConfig: areas === LAUNCH_AREAS,
            });
        } catch (error) {
            log.error("Error reading service areas", { error: (error as Error).message });
            return res.status(500).json({ message: "Internal server error" });
        }
    };

    setServiceAreas = async (req: AuthRequest, res: Response) => {
        try {
            const raw = req.body?.areas;
            if (!Array.isArray(raw)) {
                return res.status(400).json({ message: "areas must be a list" });
            }
            const cleaned = cleanServiceAreas(raw);
            // A list that was meant to say something and said nothing is a
            // typo, not an instruction to fall back to config.
            if (raw.length > 0 && cleaned.length === 0) {
                return res.status(400).json({
                    message: "No area had a city and at least one five-digit zip.",
                });
            }
            const areas = await conciergeService.setServiceAreas(cleaned);
            return res.json({ areas, fromConfig: areas === LAUNCH_AREAS });
        } catch (error) {
            log.error("Error saving service areas", { error: (error as Error).message });
            return res.status(400).json({ message: (error as Error).message });
        }
    };

    /** One storefront's own sign, which overrides its chain's. */
    setStoreLogo = async (req: AuthRequest, res: Response) => {
        try {
            const raw = req.body?.logoUrl;
            const url = typeof raw === "string" && raw.trim() ? raw.trim() : null;
            if (url) {
                try {
                    await assertPicture(url);
                } catch (e) {
                    return res.status(400).json({ message: (e as Error).message });
                }
            }
            const store = await conciergeService.setStoreLogo(String(req.params.id), url);
            return res.json({
                merchantId: store.userId,
                logoUrl: store.logoUrl,
                message: url ? "Storefront logo saved" : "Storefront logo cleared",
            });
        } catch (error) {
            log.error("Error setting a storefront logo", { error: (error as Error).message });
            return res.status(400).json({ message: (error as Error).message });
        }
    };

    // ── Store logins ────────────────────────────────────────────────

    /** The rotation for a chain, least used first. */
    storeAccounts = async (req: AuthRequest, res: Response) => {
        try {
            const chainSlug = typeof req.query.chainSlug === "string" ? req.query.chainSlug : undefined;
            const accounts = await conciergeService.storeAccounts(chainSlug);
            return res.json({ accounts });
        } catch (error) {
            log.error("Error listing concierge store accounts", { error: (error as Error).message });
            return res.status(500).json({ message: "Internal server error" });
        }
    };

    addStoreAccount = async (req: AuthRequest, res: Response) => {
        try {
            const account = await conciergeService.addStoreAccount({
                chainSlug: req.body.chainSlug,
                label: req.body.label,
                note: req.body.note,
            });
            return res.status(201).json({ message: "Account added", account });
        } catch (error) {
            const message = (error as Error).message;
            if (
                message.includes("Unknown concierge chain") ||
                message.includes("label is required") ||
                message.includes("Do not put a password")
            ) {
                return res.status(400).json({ message });
            }
            log.error("Error adding a concierge store account", { error: message });
            return res.status(500).json({ message: "Internal server error" });
        }
    };

    /** Count a use, so the next buyer gets a different login. */
    useStoreAccount = async (req: AuthRequest, res: Response) => {
        try {
            const account = await conciergeService.useStoreAccount(req.params.id);
            return res.json({ message: `Using ${account.label}`, account });
        } catch (error) {
            const message = (error as Error).message;
            if (message.includes("not found")) return res.status(404).json({ message });
            log.error("Error using a concierge store account", { error: message });
            return res.status(500).json({ message: "Internal server error" });
        }
    };

    setStoreAccountActive = async (req: AuthRequest, res: Response) => {
        try {
            const account = await conciergeService.setStoreAccountActive(
                req.params.id,
                req.body.isActive !== false,
                req.body.reason ?? null,
            );
            return res.json({
                message: account.isActive ? `${account.label} is back in rotation` : `${account.label} is out of rotation`,
                account,
            });
        } catch (error) {
            const message = (error as Error).message;
            if (message.includes("not found")) return res.status(404).json({ message });
            log.error("Error changing a concierge store account", { error: message });
            return res.status(500).json({ message: "Internal server error" });
        }
    };

    /** Create (or find) the storefront a chain's catalogue imports into. */
    provisionStore = async (req: AuthRequest, res: Response) => {
        try {
            const result = await conciergeService.provisionStore({
                chainSlug: req.body.chainSlug,
                zip: req.body.zip,
                address: req.body.address,
                branch: req.body.branch,
            });
            return res.json({
                message: result.created
                    ? `Created ${result.businessName}`
                    : `${result.businessName} already exists`,
                ...result,
            });
        } catch (error) {
            const message = (error as Error).message;
            if (
                message.includes("Unknown concierge chain") ||
                message.includes("zip code is required") ||
                message.includes("cannot be served")
            ) {
                return res.status(400).json({ message });
            }
            log.error("Error provisioning a concierge store", { error: message });
            return res.status(500).json({ message: "Internal server error" });
        }
    };

    importCatalogue = async (req: AuthRequest, res: Response) => {
        try {
            // A link instead of a paste. Nothing else about the import
            // changes: the rows a link gives are the rows the box took, and
            // they go through the same normalising and the same rules.
            let rows = req.body.rows;
            let source: { url: string; format: string; fetched: number } | undefined;
            const sourceUrl = typeof req.body.sourceUrl === "string" ? req.body.sourceUrl.trim() : "";
            if (sourceUrl) {
                const fetched = await fetchCatalogueRows(sourceUrl);
                rows = fetched.rows;
                source = { url: fetched.url, format: fetched.format, fetched: fetched.rows.length };
                if (fetched.rows.length === 0) {
                    return res.status(400).json({ message: "That link gave no rows at all." });
                }
            }

            const result = await catalogueImportService.importStore({
                merchantId: req.body.merchantId,
                storeZipCode: req.body.storeZipCode,
                storeAddress: req.body.storeAddress,
                priceBufferPercent: req.body.priceBufferPercent,
                aggregatorDiscountPercent: req.body.aggregatorDiscountPercent,
                currency: req.body.currency,
                products: req.body.products,
                rows,
                dryRun: req.body.dryRun === true,
                excludeRestricted: req.body.excludeRestricted !== false,
            });
            return res.json({
                message: result.dryRun ? "Dry run only, nothing saved" : "Catalogue imported",
                ...result,
                source,
            });
        } catch (error) {
            if (error instanceof CatalogueSourceError) {
                return res.status(400).json({ message: error.message });
            }
            const message = (error as Error).message;
            // Everything the service throws is something the operator can fix
            // by changing the file or the form.
            if (
                message.includes("required") ||
                message.includes("must be") ||
                message.includes("not found") ||
                message.includes("No products") ||
                message.includes("Too many")
            ) {
                return res.status(400).json({ message });
            }
            log.error("Error importing catalogue", { error: message });
            return res.status(500).json({ message: "Internal server error" });
        }
    };

}
