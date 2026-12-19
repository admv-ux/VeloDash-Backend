import { Request, Response } from "express";
import { AppDataSource } from "../db/data-source";
import { ShopProduct } from "../models/shop-product";
import { ShopOrder, ShopOrderStatus, ShopFulfillmentStatus } from "../models/shop-order";
import { Like } from "typeorm";
import { CatalogSyncService } from "../services/shop/catalog-sync-service";
import { StoreSyncService, UNSELLABLE } from "../services/shop/store-sync-service";
import { zendropConfigured } from "../services/shop/zendrop-client";
import { ZendropFulfillmentService, FulfillmentError } from "../services/shop/zendrop-fulfillment-service";
import { shopifyConfigured, SHOPIFY_DOMAIN } from "../services/shop/shopify-order-service";
import { loadPricingPolicy, loadFreightLimits } from "../services/shop/pricing-policy";
import { ShopRepriceService } from "../services/shop/reprice-service";
import { MerchantApplicationService, MerchantApplicationError } from "../services/shop/merchant-application-service";
import { MerchantApplicationStatus } from "../models/merchant-application";
import { catalogueTidyService } from "../services/shop/catalogue-tidy-service";
import { imageProxyHealthService } from "../services/shop/image-proxy-health";
import { basketRecoveryService } from "../services/shop/basket-recovery-service";
import { emailCaptureService, CaptureError } from "../services/shop/email-capture-service";
import logger from "../utils/logger";

const log = logger.child({ controller: "AdminShop" });

/**
 * Admin side of the shop. Unlike the public catalogue this does expose landed
 * cost, multiplier and margin, which is the whole point of having it.
 */
export class AdminShopController {
    private sync = new CatalogSyncService();
    private storeSync = new StoreSyncService();
    private applications = new MerchantApplicationService();
    private fulfillment = new ZendropFulfillmentService();
    private productRepo = () => AppDataSource.getRepository(ShopProduct);
    private orderRepo = () => AppDataSource.getRepository(ShopOrder);

    /**
     * Orders placed on the public shop. Shown in full, including the email and
     * address, because that is what support needs to answer "where is my
     * parcel".
     */
    listOrders = async (req: Request, res: Response) => {
        const page = Math.max(1, Number(req.query.page) || 1);
        const limit = Math.min(200, Number(req.query.limit) || 50);
        const where: any = {};
        if (req.query.status) where.status = req.query.status as ShopOrderStatus;
        if (req.query.fulfillmentStatus) where.fulfillmentStatus = req.query.fulfillmentStatus as ShopFulfillmentStatus;
        if (req.query.search) where.orderNumber = Like(`%${String(req.query.search).toUpperCase()}%`);

        const [orders, total] = await this.orderRepo().findAndCount({
            where,
            order: { createdAt: "DESC" },
            skip: (page - 1) * limit,
            take: limit,
        });
        res.json({ total, page, limit, orders });
    };

    /** Revenue at a glance, split by the two statuses that matter. */
    orderSummary = async (_req: Request, res: Response) => {
        const repo = this.orderRepo();
        const row = await repo
            .createQueryBuilder("o")
            .select("COUNT(*)::int", "orders")
            .addSelect("COUNT(*) FILTER (WHERE o.status = 'paid')::int", "paidOrders")
            .addSelect("COALESCE(SUM(o.total) FILTER (WHERE o.status = 'paid'), 0)", "paidRevenue")
            .addSelect("COUNT(*) FILTER (WHERE o.status = 'awaiting_payment')::int", "awaitingPayment")
            .addSelect("COUNT(*) FILTER (WHERE o.status = 'paid' AND o.\"fulfillmentStatus\" = 'not_started')::int", "awaitingFulfilment")
            .getRawOne();
        res.json({
            orders: Number(row?.orders || 0),
            paidOrders: Number(row?.paidOrders || 0),
            paidRevenue: Number(row?.paidRevenue || 0),
            awaitingPayment: Number(row?.awaitingPayment || 0),
            awaitingFulfilment: Number(row?.awaitingFulfilment || 0),
        });
    };

    /**
     * Move an order's fulfilment along by hand. Deliberately cannot touch
     * `status`: whether the money arrived is Stripe's answer, not an admin's.
     */
    updateOrder = async (req: Request, res: Response) => {
        const order = await this.orderRepo().findOne({ where: { id: req.params.id } });
        if (!order) {
            res.status(404).json({ message: "Order not found" });
            return;
        }
        const next = req.body?.fulfillmentStatus;
        if (next) {
            if (!Object.values(ShopFulfillmentStatus).includes(next)) {
                res.status(400).json({ message: "Unknown fulfilment status" });
                return;
            }
            order.fulfillmentStatus = next;
        }
        if (req.body?.fulfillmentError !== undefined) {
            order.fulfillmentError = req.body.fulfillmentError
                ? String(req.body.fulfillmentError).slice(0, 500)
                : null;
        }
        if (req.body?.shopifyOrderId !== undefined) {
            order.shopifyOrderId = req.body.shopifyOrderId ? String(req.body.shopifyOrderId).slice(0, 100) : null;
        }
        await this.orderRepo().save(order);
        log.info("Shop order updated by admin", { orderId: order.id, fulfillmentStatus: order.fulfillmentStatus });
        res.json({ order });
    };

    status = async (_req: Request, res: Response) => {
        const repo = this.productRepo();
        const [total, active, fulfillable] = await Promise.all([
            repo.count(),
            repo.count({ where: { isActive: true } }),
            repo.count({ where: { isActive: true, isFulfillable: true } }),
        ]);
        const last = await repo.findOne({ where: {}, order: { lastSyncedAt: "DESC" } });
        // A bare "155 cannot be shipped" is not something anyone can act on.
        // Grouped by reason it says which of them are one button away from
        // selling and which are never going to sell.
        const reasons: { reason: string; count: number }[] = (
            await repo
                .createQueryBuilder("p")
                .select("COALESCE(p.unsellableReason, 'Not yet diagnosed')", "reason")
                .addSelect("COUNT(*)::int", "count")
                .where("p.isActive = true AND p.isFulfillable = false")
                .groupBy("COALESCE(p.unsellableReason, 'Not yet diagnosed')")
                .orderBy("2", "DESC")
                .getRawMany()
        ).map((r) => ({ reason: String(r.reason), count: Number(r.count) }));
        const pushable = await repo.count({
            where: { isActive: true, isFulfillable: false, unsellableReason: UNSELLABLE.NOT_IN_STORE },
        });
        res.json({
            configured: zendropConfigured(),
            // `sellable` is the number the storefront actually shows. It is
            // separate from `active` because a product can be switched on here
            // and still be unshippable, which is exactly the gap that let the
            // shop list 148 products it could not dispatch one of.
            products: {
                total,
                active,
                sellable: fulfillable,
                unsellable: active - fulfillable,
                hidden: total - active,
                reasons,
                /** How many of the unsellable ones a push to the store would fix. */
                pushable,
            },
            lastSyncedAt: last?.lastSyncedAt ?? null,
        });
    };

    syncCategories = async (_req: Request, res: Response) => {
        if (!zendropConfigured()) {
            res.status(503).json({ message: "Zendrop is not configured" });
            return;
        }
        try {
            res.json({ synced: await this.sync.syncCategories() });
        } catch (e) {
            log.error("syncCategories failed", { error: (e as Error).message });
            res.status(502).json({ message: (e as Error).message });
        }
    };

    syncCategory = async (req: Request, res: Response) => {
        if (!zendropConfigured()) {
            res.status(503).json({ message: "Zendrop is not configured" });
            return;
        }
        const categoryId = Number(req.params.categoryId);
        if (!Number.isInteger(categoryId)) {
            res.status(400).json({ message: "categoryId must be an integer" });
            return;
        }
        const page = Number(req.query.page) || 1;
        const limit = Math.min(50, Number(req.query.limit) || 50);
        try {
            res.json(await this.sync.syncCategoryPage(categoryId, page, limit));
        } catch (e) {
            log.error("syncCategory failed", { categoryId, error: (e as Error).message });
            res.status(502).json({ message: (e as Error).message });
        }
    };

    /**
     * Re-read the connected Shopify store and re-price everything in it.
     *
     * This is the sync that decides what the shop can sell. `limit` runs a
     * partial pass for a quick check; a pass without one is the only kind
     * allowed to delist, since a partial pass has not seen every product.
     *
     * Slow on purpose: Zendrop rate limits a sustained run, so the service
     * paces itself and a full pass over ~125 products takes several minutes.
     */
    syncStore = async (req: Request, res: Response) => {
        if (!zendropConfigured()) {
            res.status(503).json({ message: "Zendrop is not configured" });
            return;
        }
        const limit = req.query.limit === undefined ? undefined : Number(req.query.limit);
        if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) {
            res.status(400).json({ message: "limit must be a positive integer" });
            return;
        }
        try {
            res.json(await this.storeSync.syncStore(limit));
        } catch (e) {
            log.error("syncStore failed", { error: (e as Error).message });
            res.status(502).json({ message: (e as Error).message });
        }
    };

    /**
     * POST /shop/products/:id/push
     *
     * Put one product into the Shopify store so it can be sold. Answers with
     * the outcome, because the admin pressed a button on one row and wants to
     * know whether that row is now on sale.
     */
    pushProduct = async (req: Request, res: Response) => {
        if (!zendropConfigured()) {
            res.status(503).json({ message: "Zendrop is not configured" });
            return;
        }
        const product = await this.productRepo().findOne({ where: { id: req.params.id } });
        if (!product) {
            res.status(404).json({ message: "Product not found" });
            return;
        }
        try {
            const summary = await this.storeSync.pushToStore([product.zendropProductId]);
            const result = summary.results[0];
            const fresh = await this.productRepo().findOne({ where: { id: product.id } });
            res.json({
                ok: !!result?.ok,
                message: result?.message || "Nothing happened",
                product: fresh
                    ? {
                          id: fresh.id,
                          isFulfillable: fresh.isFulfillable,
                          unsellableReason: fresh.unsellableReason,
                          retailPrice: Number(fresh.retailPrice),
                          shopifyProductId: fresh.shopifyProductId,
                      }
                    : null,
            });
        } catch (e) {
            log.error("pushProduct failed", { id: req.params.id, error: (e as Error).message });
            res.status(502).json({ message: (e as Error).message });
        }
    };

    /**
     * POST /shop/push-unsellable
     *
     * Push every product held back only because it is not in the store.
     *
     * Started in the background and answered immediately: each product needs
     * three upstream calls and up to two minutes of waiting on Shopify, so a
     * hundred of them outlasts any sensible request timeout. Progress is read
     * off /shop/status, where the unsellable count falls as it goes.
     */
    pushUnsellable = async (req: Request, res: Response) => {
        if (!zendropConfigured()) {
            res.status(503).json({ message: "Zendrop is not configured" });
            return;
        }
        const limit = req.query.limit === undefined ? undefined : Number(req.query.limit);
        if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) {
            res.status(400).json({ message: "limit must be a positive integer" });
            return;
        }
        const pending = await this.productRepo().count({
            where: { isActive: true, isFulfillable: false, unsellableReason: UNSELLABLE.NOT_IN_STORE },
        });
        if (pending === 0) {
            res.json({ started: false, queued: 0, message: "Nothing is waiting to be pushed to the store" });
            return;
        }

        try {
            // Waits only for the lock, not for the work, so the answer can
            // say whether the push is really running. It used to report
            // "Pushing 53 products" and then be refused by a sync holding
            // the lock, which read as a button that did nothing.
            const { started, queued } = await this.storeSync.startPushAllNotInStore(limit);
            if (!started) {
                res.status(409).json({
                    started: false,
                    queued: 0,
                    message: "A catalogue sync or an earlier push is still running. Try again when it finishes, in about half an hour.",
                });
                return;
            }
            res.status(202).json({
                started: true,
                queued,
                message: `Pushing ${queued} product${queued === 1 ? "" : "s"} to the store. This takes about a minute each; the catalogue updates as it goes.`,
            });
        } catch (e) {
            log.error("pushUnsellable failed to start", { error: (e as Error).message });
            res.status(500).json({ message: "Could not start the push" });
        }
    };

    /** Full rows including cost and margin, for the admin table. */
    listProducts = async (req: Request, res: Response) => {
        const page = Math.max(1, Number(req.query.page) || 1);
        const limit = Math.min(200, Number(req.query.limit) || 50);
        const qb = this.productRepo().createQueryBuilder("p").orderBy("p.updatedAt", "DESC");
        if (req.query.search) qb.andWhere("p.name ILIKE :s", { s: `%${req.query.search}%` });
        // "Show me the ones I cannot ship" is the question this table is
        // opened to answer, so it is a filter rather than 9 pages of paging.
        if (req.query.state === "unsellable") qb.andWhere("p.isActive = true AND p.isFulfillable = false");
        if (req.query.state === "sellable") qb.andWhere("p.isActive = true AND p.isFulfillable = true");
        if (req.query.state === "hidden") qb.andWhere("p.isActive = false");
        if (req.query.reason) qb.andWhere("p.unsellableReason = :r", { r: String(req.query.reason) });
        const [rows, total] = await qb.skip((page - 1) * limit).take(limit).getManyAndCount();
        res.json({
            total,
            page,
            limit,
            products: rows.map(p => ({
                id: p.id,
                zendropProductId: p.zendropProductId,
                name: p.name,
                image: p.image,
                wholesalePrice: Number(p.wholesalePrice),
                shippingCost: Number(p.shippingCost),
                dutyCost: Number(p.dutyCost),
                processingFee: Number(p.processingFee),
                // Goods, shipping, duties and the card fee. The margin is
                // measured against this, which is why the table breaks it out
                // rather than showing one figure called "cost".
                landedCost: Number(p.landedCost),
                multiplier: Number(p.multiplier),
                retailPrice: Number(p.retailPrice),
                margin: Math.round((Number(p.retailPrice) - Number(p.landedCost)) * 100) / 100,
                categoryName: p.categoryName,
                inStock: p.inStock,
                isActive: p.isActive,
                isFulfillable: p.isFulfillable,
                unsellableReason: p.unsellableReason,
                shopifyProductId: p.shopifyProductId,
                variants: (p.variants || []).map((v) => ({
                    title: v.title,
                    storeVariantId: v.storeVariantId,
                    retail: v.retail,
                    landedCost: v.landedCost,
                    inStock: v.inStock,
                })),
                lastSyncedAt: p.lastSyncedAt,
            })),
        });
    };

    /**
     * Hide a product, or override its price. An override is clamped to landed
     * cost so the shop can never be configured to sell at a loss by accident.
     */
    updateProduct = async (req: Request, res: Response) => {
        const repo = this.productRepo();
        const product = await repo.findOne({ where: { id: req.params.id } });
        if (!product) {
            res.status(404).json({ message: "Product not found" });
            return;
        }
        const { isActive, retailPrice } = req.body || {};
        if (typeof isActive === "boolean") product.isActive = isActive;
        if (retailPrice !== undefined) {
            const price = Number(retailPrice);
            if (!Number.isFinite(price) || price <= Number(product.landedCost)) {
                res.status(400).json({
                    message: `retailPrice must be above the landed cost of ${Number(product.landedCost).toFixed(2)}`,
                });
                return;
            }
            product.retailPrice = price;
        }
        await repo.save(product);
        res.json({ product: { id: product.id, isActive: product.isActive, retailPrice: Number(product.retailPrice) } });
    };

    /** The pricing policy in force, for the admin to read and to edit. */
    pricingPolicy = async (_req: Request, res: Response) => {
        res.json({ policy: await loadPricingPolicy(), freight: await loadFreightLimits() });
    };

    /** Recompute every stored price from the current rule, after a tier change. */
    /**
     * Reprice the whole catalogue from what is already stored.
     *
     * The work is in ShopRepriceService so it can also be run without an
     * HTTP request. Nothing here changes a price until this is called.
     */
    repriceAll = async (_req: Request, res: Response) => {
        res.json(await new ShopRepriceService().repriceAll());
    };

    // ---- Fulfilment -------------------------------------------------------
    //
    // Zendrop has no create_order tool, so a paid order reaches the supplier
    // only by being written into the connected Shopify store first. These
    // endpoints expose each hop of that chain separately, because when a
    // parcel is missing the question is always WHICH hop failed.

    /** Is the chain wired, what does it cost to run, and where is everything stuck. */
    fulfillmentStatus = async (_req: Request, res: Response) => {
        const repo = this.orderRepo();
        const counts: Record<string, number> = {};
        for (const s of Object.values(ShopFulfillmentStatus)) {
            counts[s] = await repo.count({ where: { status: ShopOrderStatus.PAID, fulfillmentStatus: s } });
        }
        let credit: any = null;
        let creditError: string | null = null;
        if (zendropConfigured()) {
            try {
                credit = await this.fulfillment.creditBalance();
            } catch (e) {
                creditError = (e as Error).message.slice(0, 200);
            }
        }
        res.json({
            zendropConfigured: zendropConfigured(),
            shopifyConfigured: shopifyConfigured(),
            shopifyDomain: SHOPIFY_DOMAIN,
            paidOrders: await repo.count({ where: { status: ShopOrderStatus.PAID } }),
            byFulfillmentStatus: counts,
            zendropCredit: credit,
            zendropCreditError: creditError,
        });
    };

    /** Write a paid order into Shopify so Zendrop can see it. */
    pushOrder = async (req: Request, res: Response) => {
        try {
            const order = await this.fulfillment.pushToStore(req.params.id);
            res.json({ success: true, order });
        } catch (e) {
            this.fail(res, e, "Could not push the order to the store");
        }
    };

    /** Look for the order Zendrop ingested from Shopify. */
    linkOrder = async (req: Request, res: Response) => {
        try {
            const order = await this.fulfillment.linkZendropOrder(req.params.id);
            res.json({ success: true, linked: Boolean(order.zendropOrderId), order });
        } catch (e) {
            this.fail(res, e, "Could not look the order up in Zendrop");
        }
    };

    /**
     * Fulfil an order. SPENDS MONEY, and only when `confirm` is true.
     *
     * Without confirm it returns the cost and changes nothing, which is what
     * the dashboard shows before asking.
     */
    fulfillOrder = async (req: Request, res: Response) => {
        try {
            const out = await this.fulfillment.fulfill(req.params.id, {
                confirm: req.body?.confirm === true,
                useCredits: req.body?.useCredits === true,
            });
            if (out.dispatched) {
                log.info("Admin dispatched a fulfilment", {
                    orderId: req.params.id, cost: out.preview.total, admin: (req as any).user?.id,
                });
            }
            res.json({ success: true, ...out });
        } catch (e) {
            this.fail(res, e, "Could not fulfil the order");
        }
    };

    /** Re-read status, cost and tracking from Zendrop. */
    refreshOrder = async (req: Request, res: Response) => {
        try {
            const order = await this.fulfillment.refresh(req.params.id);
            res.json({ success: true, order });
        } catch (e) {
            this.fail(res, e, "Could not refresh the order from Zendrop");
        }
    };

    /** Carrier scans for one tracking number. */
    trackingEvents = async (req: Request, res: Response) => {
        const num = String(req.query.number || "").trim();
        if (!num) return res.status(400).json({ success: false, message: "A tracking number is required" });
        try {
            res.json({ success: true, events: await this.fulfillment.trackingEvents(num) });
        } catch (e) {
            this.fail(res, e, "Could not read the tracking history");
        }
    };

    private fail(res: Response, e: unknown, fallback: string) {
        if (e instanceof FulfillmentError) {
            return res.status(e.statusCode).json({ success: false, message: e.message });
        }
        log.error(fallback, { error: (e as Error).message });
        res.status(502).json({ success: false, message: (e as Error).message || fallback });
    }

    /** The first order offer, the list it has built, and who asked to leave. */
    welcomeOffer = async (_req: Request, res: Response) => {
        try {
            res.json(await emailCaptureService.stats());
        } catch (e) {
            log.error("welcomeOffer failed", { error: (e as Error).message });
            res.status(500).json({ message: "Could not load the welcome offer" });
        }
    };

    /**
     * Set the offer. The code has to be created in Stripe first: this stores
     * the string and nothing more, and an offer with no code stays off.
     */
    setWelcomeOffer = async (req: Request, res: Response) => {
        try {
            const policy = await emailCaptureService.setPolicy({
                enabled: req.body?.enabled,
                label: req.body?.label,
                code: req.body?.code,
                signupEnabled: req.body?.signupEnabled,
                signupLabel: req.body?.signupLabel,
            });
            res.json({ policy });
        } catch (e) {
            if (e instanceof CaptureError) {
                res.status(e.statusCode).json({ message: e.message });
                return;
            }
            log.error("setWelcomeOffer failed", { error: (e as Error).message });
            res.status(500).json({ message: "Could not save the welcome offer" });
        }
    };

    /** What abandoned baskets are costing, and whether the nudge is on. */
    basketRecovery = async (_req: Request, res: Response) => {
        try {
            res.json(await basketRecoveryService.stats());
        } catch (e) {
            log.error("basketRecovery failed", { error: (e as Error).message });
            res.status(500).json({ message: "Could not load basket recovery" });
        }
    };

    /**
     * Turn the nudge on or off and set how long to wait.
     *
     * This is the switch that decides whether email reaches real customers, so
     * it is logged loudly by the service and lives behind the admin role.
     */
    setBasketRecovery = async (req: Request, res: Response) => {
        try {
            const policy = await basketRecoveryService.setPolicy({
                enabled: req.body?.enabled,
                delayMinutes: req.body?.delayMinutes,
            });
            res.json({ policy });
        } catch (e) {
            res.status(400).json({ message: (e as Error).message });
        }
    };

    /**
     * Sweep now instead of waiting for the next tick. Still refuses to send
     * anything while the switch is off.
     */
    runBasketRecovery = async (_req: Request, res: Response) => {
        try {
            const base = (process.env.SHOP_BASE_URL || "https://shopvelodash.com").replace(/\/+$/, "");
            res.json(await basketRecoveryService.runOnce(base));
        } catch (e) {
            log.error("runBasketRecovery failed", { error: (e as Error).message });
            res.status(500).json({ message: "Could not run basket recovery" });
        }
    };

    /**
     * Preview or apply the name and category rules over the stored catalogue.
     *
     * Defaults to a dry run: a pass that silently recategorised a thousand
     * products would be very hard to undo, so applying it has to be asked
     * for. ?apply=true writes.
     */
    tidyCatalogue = async (req: Request, res: Response) => {
        try {
            const apply = req.query.apply === "true" || req.body?.apply === true;
            res.json(await catalogueTidyService.run({ dryRun: !apply }));
        } catch (e) {
            log.error("tidyCatalogue failed", { error: (e as Error).message });
            res.status(500).json({ message: "Could not tidy the catalogue" });
        }
    };

    /**
     * GET /admin/shop/images - is the shop still serving its own photos?
     *
     * The nginx block that fetches them lives only on the VPS, so losing it
     * breaks every product picture at once and nothing else would say so.
     */
    imageProxy = async (_req: Request, res: Response) => {
        try {
            res.json(await imageProxyHealthService.check());
        } catch (e) {
            log.error("imageProxy check failed", { error: (e as Error).message });
            res.status(500).json({ message: "Could not check the image proxy" });
        }
    };

    listApplications = async (req: Request, res: Response) => {
        const status = req.query.status as MerchantApplicationStatus | undefined;
        const page = Math.max(1, Number(req.query.page) || 1);
        const limit = Math.min(200, Number(req.query.limit) || 50);
        res.json(await this.applications.list(status, page, limit));
    };

    updateApplication = async (req: Request, res: Response) => {
        try {
            const row = await this.applications.update(req.params.id, {
                status: req.body?.status,
                adminNotes: req.body?.adminNotes,
            });
            res.json({ application: row });
        } catch (e) {
            if (e instanceof MerchantApplicationError) {
                res.status(404).json({ message: e.message });
                return;
            }
            log.error("updateApplication failed", { error: (e as Error).message });
            res.status(500).json({ message: "Could not update the application" });
        }
    };
}
