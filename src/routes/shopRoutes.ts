import { Router } from "express";
import { ShopController } from "../controllers/ShopController";
import rateLimit from "express-rate-limit";

const router = Router();
const shop = new ShopController();

/** The application form is open to the internet, so it gets its own tight cap. */
const applicationLimiter = rateLimit({
    windowMs: 60 * 60_000,
    limit: 5,
    standardHeaders: true,
    legacyHeaders: false,
    message: { message: "Too many applications from this address. Please try again later." },
});

/**
 * Public storefront catalogue.
 *
 * Deliberately NOT behind apiKeyMiddleware or requireAuth: shopvelodash.com is
 * a public shop and browsing must work for someone who has never signed in.
 * These endpoints expose retail prices and product copy only, never wholesale
 * cost or margin.
 */

/**
 * @openapi
 * /shop/products:
 *   get:
 *     tags: [Shop]
 *     summary: Browse the catalogue
 *     parameters:
 *       - { in: query, name: search, schema: { type: string } }
 *       - { in: query, name: categoryId, schema: { type: integer } }
 *       - { in: query, name: minPrice, schema: { type: number } }
 *       - { in: query, name: maxPrice, schema: { type: number } }
 *       - { in: query, name: sort, schema: { type: string, enum: [price_asc, price_desc, newest, name] } }
 *       - { in: query, name: page, schema: { type: integer } }
 *       - { in: query, name: limit, schema: { type: integer } }
 *     responses:
 *       200: { description: Matching products }
 */
router.get("/products", shop.listProducts);

/**
 * @openapi
 * /shop/categories:
 *   get:
 *     tags: [Shop]
 *     summary: Categories we carry stock in
 *     responses:
 *       200: { description: Category list }
 */
router.get("/categories", shop.getCategories);

/**
 * @openapi
 * /shop/price-range:
 *   get:
 *     tags: [Shop]
 *     summary: Lowest and highest retail price in stock
 *     responses:
 *       200: { description: Price bounds }
 */
router.get("/price-range", shop.getPriceRange);

/**
 * @openapi
 * /shop/products/{id}:
 *   get:
 *     tags: [Shop]
 *     summary: One product
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: The product }
 *       404: { description: Not found }
 */
router.get("/products/:id", shop.getProduct);

/**
 * @openapi
 * /shop/merchant-applications:
 *   post:
 *     tags: [Shop]
 *     summary: Apply to sell on VeloDash
 *     responses:
 *       201: { description: Application received }
 *       400: { description: Missing or invalid details }
 */
router.post("/merchant-applications", applicationLimiter, shop.submitMerchantApplication);

/** Checkout creates a Stripe session per call, so it gets its own cap. */
const checkoutLimiter = rateLimit({
    windowMs: 15 * 60_000,
    limit: 20,
    standardHeaders: true,
    legacyHeaders: false,
    message: { message: "Too many checkout attempts. Please try again shortly." },
});

/**
 * The signup box is open to the internet and sends mail, so it is the tightest
 * cap on the shop: enough for a household behind one address, not enough to
 * walk a list of addresses through it.
 */
const subscribeLimiter = rateLimit({
    windowMs: 60 * 60_000,
    limit: 6,
    standardHeaders: true,
    legacyHeaders: false,
    message: { message: "Too many attempts. Please try again later." },
});

/** Reopening a basket creates a Stripe session, so it is capped like checkout. */
const resumeLimiter = rateLimit({
    windowMs: 60 * 60_000,
    limit: 10,
    standardHeaders: true,
    legacyHeaders: false,
    message: { message: "Too many attempts. Please try again later." },
});

/**
 * @openapi
 * /shop/checkout:
 *   post:
 *     tags: [Shop]
 *     summary: Start a Stripe hosted checkout for a guest basket
 *     responses:
 *       201: { description: Order created, returns the Stripe checkout URL }
 *       400: { description: Basket is empty or invalid }
 *       409: { description: An item is unavailable or out of stock }
 *       502: { description: Stripe could not be reached }
 */
router.post("/checkout", checkoutLimiter, shop.startCheckout);

/**
 * Pricing a basket is cheap for us but can reach Zendrop on a cache miss, so
 * it gets its own, looser limit: a shopper comparing a few destinations is
 * normal behaviour and must not burn their checkout allowance.
 */
const quoteLimiter = rateLimit({
    windowMs: 15 * 60_000,
    limit: 120,
    standardHeaders: true,
    legacyHeaders: false,
    message: { message: "Too many pricing requests. Please try again shortly." },
});

/**
 * @openapi
 * /shop/quote:
 *   post:
 *     tags: [Shop]
 *     summary: Price a basket for a destination without creating an order
 *     responses:
 *       200: { description: Subtotal, shipping and total for that country }
 *       400: { description: Basket invalid, or we do not deliver there }
 *       409: { description: An item cannot be shipped to that country }
 */
router.post("/quote", quoteLimiter, shop.quoteBasket);

/**
 * @openapi
 * /shop/shipping-countries:
 *   get:
 *     tags: [Shop]
 *     summary: Destinations checkout currently accepts
 *     responses:
 *       200: { description: ISO 3166-1 alpha-2 codes }
 */
router.get("/shipping-countries", shop.getShippingCountries);

/**
 * @openapi
 * /shop/welcome-offer:
 *   get:
 *     tags: [Shop]
 *     summary: Whether the deals list is open, and whether a first order offer is running
 *     responses:
 *       200: { description: The labels, never the code }
 */
router.get("/welcome-offer", shop.welcomeOffer);

/**
 * @openapi
 * /shop/sell-access:
 *   get:
 *     tags: [Shop]
 *     summary: Whether a merchant in that country lists their own goods or applies
 *     responses:
 *       200: { description: country and sellingEnabled }
 */
router.get("/sell-access", shop.sellAccess);

/**
 * @openapi
 * /shop/same-day:
 *   get:
 *     tags: [Shop]
 *     summary: Where Same Day covers, and which shops are set up in a zip
 *     responses:
 *       200: { description: Coverage areas, the brands we buy from, and the shops in that zip }
 */
router.get("/same-day", shop.sameDay);

/**
 * Same Day ordering from the website.
 *
 * Reads are open like the rest of the storefront. Placing an order opens a
 * Stripe session and writes a row, so it is capped like the catalogue's own
 * checkout, and the address proxy is capped harder still: it spends our
 * Google key one call at a time and is the only thing here that costs money
 * to be hammered.
 */
const addressLimiter = rateLimit({
    windowMs: 15 * 60_000,
    limit: 120,
    standardHeaders: true,
    legacyHeaders: false,
    message: { message: "Too many address lookups. Please try again shortly." },
});

router.get("/same-day/stores", shop.sameDayStores);
router.get("/same-day/stores/:id/shelf", shop.sameDayShelf);
router.get("/same-day/stores/:id/windows", shop.sameDayWindows);
router.get("/same-day/address", addressLimiter, shop.sameDayAddressSuggest);
router.get("/same-day/address/:placeId", addressLimiter, shop.sameDayAddressDetails);
router.post("/same-day/checkout", checkoutLimiter, shop.sameDayCheckout);
// The session form comes first: Stripe returns to it with no order id.
router.get("/same-day/orders", shop.sameDayOrder);
router.get("/same-day/orders/:id", shop.sameDayOrder);

/**
 * @openapi
 * /shop/subscribe:
 *   post:
 *     tags: [Shop]
 *     summary: Ask to hear about deals and discounts. Never required to buy
 *     responses:
 *       200: { description: Accepted. sent says whether a code went out }
 *       409: { description: Signups are closed }
 */
router.post("/subscribe", subscribeLimiter, shop.subscribe);

/**
 * @openapi
 * /shop/unsubscribe:
 *   post:
 *     tags: [Shop]
 *     summary: Stop mailing an address
 *     responses:
 *       200: { description: Done }
 */
router.post("/unsubscribe", subscribeLimiter, shop.unsubscribe);

/**
 * @openapi
 * /shop/orders/{id}:
 *   get:
 *     tags: [Shop]
 *     summary: One order, looked up by its id
 *     description: The order uuid is unguessable and acts as the capability token, so a guest can see their own order without an account.
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: The order }
 *       404: { description: Not found }
 */
router.get("/orders/:id", shop.getOrder);

/**
 * @openapi
 * /shop/orders/{id}/resume:
 *   post:
 *     tags: [Shop]
 *     summary: Reopen checkout for a basket that was never paid for
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: A fresh Stripe Checkout URL }
 *       409: { description: Already paid, cancelled, or empty }
 */
router.post("/orders/:id/resume", resumeLimiter, shop.resumeCheckout);

export default router;
