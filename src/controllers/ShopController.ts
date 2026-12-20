import { Request, Response } from "express";
import { ShopCatalogService } from "../services/shop/shop-catalog-service";
import { MerchantApplicationService, MerchantApplicationError } from "../services/shop/merchant-application-service";
import { ShopCheckoutService, CheckoutError } from "../services/shop/shop-checkout-service";
import { emailCaptureService, CaptureError } from "../services/shop/email-capture-service";
import { merchantAccessService } from "../services/merchant-access-service";
import { conciergeService } from "../services/concierge-service";
import {
    LAUNCH_AREAS,
    launchAreaForZip,
    normaliseZip,
    CONCIERGE_CHAINS,
    ConciergeTier,
} from "../config/concierge-chains";
import logger from "../utils/logger";

const log = logger.child({ controller: "Shop" });

/** Public storefront reads. No auth: browsing must not require an account. */
export class ShopController {
    private catalog = new ShopCatalogService();
    private applications = new MerchantApplicationService();
    private checkout = new ShopCheckoutService();

    /**
     * Where Stripe sends the shopper back to. Built here, never taken from the
     * request: a success_url the caller supplies is an open redirect, and it
     * is one Stripe itself would send the victim to.
     */
    private get shopBaseUrl(): string {
        return (process.env.SHOP_BASE_URL || "https://shopvelodash.com").replace(/\/+$/, "");
    }

    /**
     * POST /shop/checkout
     * Public and guest friendly. Takes ids and quantities only; every price
     * is recomputed from our own records.
     */
    startCheckout = async (req: Request, res: Response) => {
        try {
            const result = await this.checkout.createCheckout({
                lines: req.body?.items,
                email: req.body?.email,
                country: req.body?.country,
                successUrl: `${this.shopBaseUrl}/order/{ORDER_ID}`,
                cancelUrl: `${this.shopBaseUrl}/cart?cancelled=1`,
            });
            res.status(201).json(result);
        } catch (e) {
            if (e instanceof CheckoutError) {
                res.status(e.statusCode).json({ message: e.message });
                return;
            }
            log.error("startCheckout failed", { error: (e as Error).message });
            res.status(500).json({ message: "Could not start checkout" });
        }
    };

    /**
     * POST /shop/quote - price a basket for a destination without creating an
     * order.
     *
     * The cart needs to show what a country adds before anyone commits to
     * paying, and shipping is quoted per product per country, so it cannot be
     * worked out in the browser.
     */
    quoteBasket = async (req: Request, res: Response) => {
        try {
            const country = await this.checkout.resolveCountry(req.body?.country);
            const quote = await this.checkout.quote(req.body?.items, country);
            res.json({
                country: quote.country,
                subtotal: quote.subtotal,
                shippingTotal: quote.shippingTotal,
                total: quote.total,
                items: quote.items.map((i) => ({
                    productId: i.productId,
                    variantId: i.variantId,
                    name: i.name,
                    quantity: i.quantity,
                    lineTotal: i.lineTotal,
                })),
            });
        } catch (e) {
            if (e instanceof CheckoutError) {
                res.status(e.statusCode).json({ message: e.message });
                return;
            }
            log.error("quoteBasket failed", { error: (e as Error).message });
            res.status(500).json({ message: "Could not price that basket" });
        }
    };

    /** GET /shop/orders/:id - the uuid is the capability token. */
    getOrder = async (req: Request, res: Response) => {
        try {
            const order = await this.checkout.getOrder(req.params.id);
            if (!order) {
                res.status(404).json({ message: "Order not found" });
                return;
            }
            res.json({
                order: {
                    id: order.id,
                    orderNumber: order.orderNumber,
                    email: order.email,
                    items: order.items,
                    subtotal: Number(order.subtotal),
                    // Without this the page shows item lines that do not add
                    // up to the total, which reads as an unexplained charge.
                    shippingTotal: Number(order.shippingTotal),
                    shippingCountry: order.shippingCountry,
                    total: Number(order.total),
                    currency: order.currency,
                    status: order.status,
                    fulfillmentStatus: order.fulfillmentStatus,
                    // Carrier tracking, so the order page can answer "where is
                    // it" without the customer having to ask anyone.
                    tracking: order.tracking || [],
                    paidAt: order.paidAt,
                    shippingAddress: order.shippingAddress,
                    createdAt: order.createdAt,
                },
            });
        } catch (e) {
            log.error("getOrder failed", { error: (e as Error).message });
            res.status(500).json({ message: "Could not load order" });
        }
    };

    /**
     * POST /shop/orders/:id/resume
     *
     * Pay for a basket that was started and left. The order uuid is the only
     * credential, exactly as it is for reading the order, and that is already
     * the weakest thing it protects: the worst a stranger with the link can do
     * here is pay someone else's bill.
     */
    resumeCheckout = async (req: Request, res: Response) => {
        try {
            const result = await this.checkout.resumeCheckout({
                orderId: req.params.id,
                successUrl: `${this.shopBaseUrl}/order/{ORDER_ID}`,
                cancelUrl: `${this.shopBaseUrl}/order/{ORDER_ID}`,
            });
            res.json(result);
        } catch (e) {
            if (e instanceof CheckoutError) {
                res.status(e.statusCode).json({ message: e.message });
                return;
            }
            log.error("resumeCheckout failed", { error: (e as Error).message });
            res.status(500).json({ message: "Could not reopen that order" });
        }
    };

    /**
     * GET /shop/welcome-offer
     *
     * Says whether there is an offer and what it is called. Deliberately NOT
     * the code: the code is the thing the email address buys.
     */
    welcomeOffer = async (_req: Request, res: Response) => {
        try {
            const policy = await emailCaptureService.policy();
            res.json({
                enabled: policy.enabled,
                label: policy.label,
                signupEnabled: policy.signupEnabled,
                signupLabel: policy.signupLabel,
            });
        } catch (e) {
            log.error("welcomeOffer failed", { error: (e as Error).message });
            // A failure here must not break the page it sits on.
            res.json({ enabled: false, label: "", signupEnabled: false, signupLabel: "" });
        }
    };

    /** POST /shop/subscribe - take an email, send the code to it. */
    subscribe = async (req: Request, res: Response) => {
        try {
            const result = await emailCaptureService.subscribe(req.body?.email, req.body?.source);
            // The same answer whichever branch ran, so the form cannot be used
            // to find out who is already on the list.
            res.json({ ok: true, sent: result.sent });
        } catch (e) {
            if (e instanceof CaptureError) {
                res.status(e.statusCode).json({ message: e.message });
                return;
            }
            log.error("subscribe failed", { error: (e as Error).message });
            res.status(500).json({ message: "Could not sign you up just now" });
        }
    };

    /** POST /shop/unsubscribe - and it always answers yes. */
    unsubscribe = async (req: Request, res: Response) => {
        try {
            await emailCaptureService.unsubscribe(req.body?.email);
            res.json({ ok: true });
        } catch (e) {
            log.error("unsubscribe failed", { error: (e as Error).message });
            res.status(500).json({ message: "Could not update that address" });
        }
    };

    /**
     * GET /shop/sell-access?country=US
     *
     * Whether somebody in that country lists their own goods or applies. The
     * website asks so its Sell page can say the true thing rather than
     * inviting listings we would refuse at the end.
     */
    sellAccess = async (req: Request, res: Response) => {
        const country = String(req.query.country ?? "").trim().toUpperCase();
        try {
            res.json({
                country: country || null,
                // No country given reads as closed on the page, which shows the
                // application. That is the safe way round: the form works
                // everywhere, a listing invitation does not.
                sellingEnabled: country ? await merchantAccessService.canSellFrom(country) : false,
            });
        } catch (e) {
            log.error("sellAccess failed", { error: (e as Error).message });
            res.json({ country: country || null, sellingEnabled: false });
        }
    };

    /**
     * GET /shop/same-day?zip=90015
     *
     * What Same Day covers. With a zip it answers for that zip and names the
     * shops actually set up there; without one it lists the areas.
     *
     * Public, so it says nothing about where a catalogue comes from, what a
     * club membership costs us or how an order is placed. Chain names are
     * already what a customer sees when they order, and nothing else here is.
     */
    sameDay = async (req: Request, res: Response) => {
        try {
            const zip = normaliseZip(req.query.zip as string);
            // The areas the desk set, which is what the rule uses too.
            const serviceAreas = await conciergeService.serviceAreas();
            const areas = serviceAreas.map((a) => ({ city: a.city, state: a.state, zips: a.zips }));
            // The brands we buy from, by shelf, with their marks. A name and
            // a logo is what a shopper asking "can you get me Costco" wants;
            // which branch somebody has set up is ours to know, so the
            // branch list is still nowhere near this payload.
            const logos = await conciergeService.chainLogoMap();
            const forTier = (tier: ConciergeTier) =>
                CONCIERGE_CHAINS.filter((c) => c.tier === tier).map((c) => ({
                    name: c.name,
                    logoUrl: logos[c.slug] || null,
                }));
            const chains = {
                grocery: forTier(ConciergeTier.GROCERY_RETAIL),
                fastFood: forTier(ConciergeTier.FAST_FOOD),
                pharmacy: forTier(ConciergeTier.PHARMACY_OTC),
            };

            if (!zip) {
                return res.json({ areas, chains, zip: null, covered: false, area: null, stores: [] });
            }

            const area = launchAreaForZip(zip, serviceAreas);
            const stores = area ? await conciergeService.publicStoresInZip(zip) : [];
            return res.json({
                zip,
                // Covered means a driver works there AND a shop is set up. One
                // without the other is a promise we cannot keep.
                covered: Boolean(area) && stores.length > 0,
                area: area ? { city: area.city, state: area.state } : null,
                stores,
                areas,
                chains,
            });
        } catch (e) {
            log.error("sameDay failed", { error: (e as Error).message });
            res.status(500).json({ message: "Could not load same day coverage" });
        }
    };

    /** GET /shop/shipping-countries - so the storefront can say where it ships. */
    getShippingCountries = async (_req: Request, res: Response) => {
        try {
            // Destinations only. This deliberately does NOT report which
            // countries stock ships from: that is supplier information, and a
            // public endpoint is a public disclosure however the page uses it.
            res.json({ countries: await this.checkout.allowedCountries() });
        } catch (e) {
            log.error("getShippingCountries failed", { error: (e as Error).message });
            res.status(500).json({ message: "Could not load shipping countries" });
        }
    };

    listProducts = async (req: Request, res: Response) => {
        try {
            const num = (v: any) => (v === undefined || v === "" ? undefined : Number(v));
            const result = await this.catalog.list({
                search: (req.query.search as string) || undefined,
                categoryId: num(req.query.categoryId),
                minPrice: num(req.query.minPrice),
                maxPrice: num(req.query.maxPrice),
                sort: req.query.sort as any,
                page: num(req.query.page),
                limit: num(req.query.limit),
            });
            res.json(result);
        } catch (e) {
            log.error("listProducts failed", { error: (e as Error).message });
            res.status(500).json({ message: "Could not load products" });
        }
    };

    getProduct = async (req: Request, res: Response) => {
        try {
            const product = await this.catalog.getById(req.params.id);
            if (!product) {
                res.status(404).json({ message: "Product not found" });
                return;
            }
            res.json({ product });
        } catch (e) {
            log.error("getProduct failed", { error: (e as Error).message });
            res.status(500).json({ message: "Could not load product" });
        }
    };

    getCategories = async (_req: Request, res: Response) => {
        try {
            res.json({ categories: await this.catalog.categories() });
        } catch (e) {
            log.error("getCategories failed", { error: (e as Error).message });
            res.status(500).json({ message: "Could not load categories" });
        }
    };

    getPriceRange = async (_req: Request, res: Response) => {
        try {
            res.json(await this.catalog.priceRange());
        } catch (e) {
            log.error("getPriceRange failed", { error: (e as Error).message });
            res.status(500).json({ message: "Could not load price range" });
        }
    };

    /** Public "Sell with VeloDash" form. No account needed to apply. */
    submitMerchantApplication = async (req: Request, res: Response) => {
        try {
            const application = await this.applications.submit(req.body || {});
            res.status(201).json({ id: application.id, status: application.status });
        } catch (e) {
            if (e instanceof MerchantApplicationError) {
                res.status(400).json({ message: e.message });
                return;
            }
            log.error("submitMerchantApplication failed", { error: (e as Error).message });
            res.status(500).json({ message: "Could not submit your application" });
        }
    };
}
