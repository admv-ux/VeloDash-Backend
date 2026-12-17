import { ShopCheckoutService, CheckoutError } from "../src/services/shop/shop-checkout-service";
import { ShopOrderStatus } from "../src/models/shop-order";

/**
 * Resuming an abandoned basket.
 *
 * Twenty baskets expired unpaid in November and the shopper had no way back to
 * any of them. This is that road, and the risk it carries is the opposite of
 * the usual one: not a shopper paying too little, but a shopper being charged
 * twice, charged a price they never saw, or charged for an order that was
 * already paid.
 */

const SUCCESS = "https://shopvelodash.com/order/{ORDER_ID}";
const CANCEL = "https://shopvelodash.com/order/{ORDER_ID}";

const order = (over: any = {}): any => ({
    id: "11111111-2222-3333-4444-555555555555",
    orderNumber: "VD-ABC123",
    email: "shopper@example.com",
    items: [
        {
            productId: "p1",
            name: "Silicone Utensil Set",
            image: "https://cdn.example.com/a.jpg",
            unitPrice: 40.99,
            quantity: 1,
            lineTotal: 40.99,
        },
    ],
    subtotal: "40.99",
    shippingTotal: "0.00",
    total: "40.99",
    currency: "USD",
    shippingCountry: "US",
    status: ShopOrderStatus.AWAITING_PAYMENT,
    stripeSessionId: null,
    ...over,
});

function build(row: any, stripeOver: any = {}) {
    const svc = new ShopCheckoutService();
    const saved: any[] = [];
    (svc as any).orderRepo = {
        findOne: jest.fn().mockResolvedValue(row),
        save: jest.fn(async (e: any) => {
            saved.push({ ...e });
            return e;
        }),
    };
    const stripe = {
        checkout: {
            sessions: {
                create: jest.fn().mockResolvedValue({
                    id: "cs_new",
                    url: "https://checkout.stripe.com/c/pay/cs_new",
                }),
                retrieve: jest.fn().mockResolvedValue({ status: "expired", url: null }),
                ...stripeOver,
            },
        },
    };
    jest.spyOn(
        require("../src/services/payment/payment-provider-registry").paymentProviderRegistry,
        "getStripeProvider",
    ).mockReturnValue({ client: stripe });
    return { svc, stripe, saved };
}

const resume = (svc: ShopCheckoutService, orderId = order().id) =>
    svc.resumeCheckout({ orderId, successUrl: SUCCESS, cancelUrl: CANCEL });

afterEach(() => jest.restoreAllMocks());

describe("what it refuses", () => {
    it("404s an order that does not exist", async () => {
        const { svc } = build(null);
        await expect(resume(svc)).rejects.toMatchObject({ statusCode: 404 });
    });

    it("refuses an order that is already paid", async () => {
        const { svc, stripe } = build(order({ status: ShopOrderStatus.PAID }));
        await expect(resume(svc)).rejects.toMatchObject({ statusCode: 409 });
        expect(stripe.checkout.sessions.create).not.toHaveBeenCalled();
    });

    it("refuses a cancelled order", async () => {
        const { svc, stripe } = build(order({ status: ShopOrderStatus.CANCELLED }));
        await expect(resume(svc)).rejects.toMatchObject({ statusCode: 409 });
        expect(stripe.checkout.sessions.create).not.toHaveBeenCalled();
    });

    it("refuses a basket with no lines left on it", async () => {
        const { svc } = build(order({ items: [] }));
        await expect(resume(svc)).rejects.toMatchObject({ statusCode: 409 });
    });

    it("refuses a basket whose items column is not an array", async () => {
        const { svc } = build(order({ items: null }));
        await expect(resume(svc)).rejects.toMatchObject({ statusCode: 409 });
    });

    it("raises a CheckoutError, so the controller maps the status", async () => {
        const { svc } = build(null);
        await expect(resume(svc)).rejects.toBeInstanceOf(CheckoutError);
    });
});

describe("a failed payment", () => {
    it("is reopened and set back to awaiting payment", async () => {
        const row = order({ status: ShopOrderStatus.PAYMENT_FAILED });
        const { svc } = build(row);
        const out = await resume(svc);
        expect(out.checkoutUrl).toBe("https://checkout.stripe.com/c/pay/cs_new");
        expect(row.status).toBe(ShopOrderStatus.AWAITING_PAYMENT);
    });
});

describe("the price the shopper gets", () => {
    it("is the one they were quoted, not a fresh one", async () => {
        const row = order();
        const { svc, stripe } = build(row);
        await resume(svc);
        const args = stripe.checkout.sessions.create.mock.calls[0][0];
        expect(args.line_items).toHaveLength(1);
        expect(args.line_items[0].price_data.unit_amount).toBe(4099);
        expect(args.line_items[0].quantity).toBe(1);
    });

    it("carries the shipping line the basket was priced with", async () => {
        const row = order({ shippingTotal: "12.50" });
        const { svc, stripe } = build(row);
        await resume(svc);
        const args = stripe.checkout.sessions.create.mock.calls[0][0];
        expect(args.line_items).toHaveLength(2);
        expect(args.line_items[1].price_data.unit_amount).toBe(1250);
    });

    it("omits the shipping line when shipping was free", async () => {
        const { svc, stripe } = build(order({ shippingTotal: "0.00" }));
        await resume(svc);
        expect(stripe.checkout.sessions.create.mock.calls[0][0].line_items).toHaveLength(1);
    });

    it("never re-reads the catalogue", async () => {
        const svcProduct = jest.spyOn(ShopCheckoutService.prototype, "quote");
        const { svc } = build(order());
        await resume(svc);
        expect(svcProduct).not.toHaveBeenCalled();
    });
});

describe("the session it opens", () => {
    it("only allows the country the basket was priced for", async () => {
        const { svc, stripe } = build(order({ shippingCountry: "GB" }));
        await resume(svc);
        const args = stripe.checkout.sessions.create.mock.calls[0][0];
        expect(args.shipping_address_collection.allowed_countries).toEqual(["GB"]);
    });

    it("falls back to US when the row has no country", async () => {
        const { svc, stripe } = build(order({ shippingCountry: null }));
        await resume(svc);
        expect(
            stripe.checkout.sessions.create.mock.calls[0][0].shipping_address_collection
                .allowed_countries,
        ).toEqual(["US"]);
    });

    it("carries both ids so the webhook can find the order", async () => {
        const row = order();
        const { svc, stripe } = build(row);
        await resume(svc);
        const args = stripe.checkout.sessions.create.mock.calls[0][0];
        expect(args.metadata).toEqual({ shopOrderId: row.id, orderNumber: row.orderNumber });
        expect(args.payment_intent_data.metadata).toEqual(args.metadata);
    });

    it("substitutes the order id into both return URLs", async () => {
        const row = order();
        const { svc, stripe } = build(row);
        await resume(svc);
        const args = stripe.checkout.sessions.create.mock.calls[0][0];
        expect(args.success_url).toBe(`https://shopvelodash.com/order/${row.id}`);
        expect(args.cancel_url).toBe(`https://shopvelodash.com/order/${row.id}`);
    });

    it("still accepts a promotion code", async () => {
        const { svc, stripe } = build(order());
        await resume(svc);
        expect(stripe.checkout.sessions.create.mock.calls[0][0].allow_promotion_codes).toBe(true);
    });

    it("prefills the email it already has", async () => {
        const { svc, stripe } = build(order());
        await resume(svc);
        expect(stripe.checkout.sessions.create.mock.calls[0][0].customer_email).toBe(
            "shopper@example.com",
        );
    });

    it("sends no customer_email at all when there is none, because Stripe rejects an empty one", async () => {
        const { svc, stripe } = build(order({ email: "" }));
        await resume(svc);
        expect(stripe.checkout.sessions.create.mock.calls[0][0]).not.toHaveProperty("customer_email");
    });

    it("records the new session id on the order", async () => {
        const row = order();
        const { svc } = build(row);
        await resume(svc);
        expect(row.stripeSessionId).toBe("cs_new");
    });

    it("turns a Stripe failure into a 502 rather than a crash", async () => {
        const { svc } = build(order(), {
            create: jest.fn().mockRejectedValue(new Error("Stripe is down")),
        });
        await expect(resume(svc)).rejects.toMatchObject({ statusCode: 502 });
    });
});

describe("a session that is still open", () => {
    it("is reused rather than duplicated", async () => {
        const { svc, stripe } = build(order({ stripeSessionId: "cs_old" }), {
            retrieve: jest.fn().mockResolvedValue({
                status: "open",
                url: "https://checkout.stripe.com/c/pay/cs_old",
            }),
        });
        const out = await resume(svc);
        expect(out.checkoutUrl).toBe("https://checkout.stripe.com/c/pay/cs_old");
        expect(stripe.checkout.sessions.create).not.toHaveBeenCalled();
    });

    it("is replaced once it has expired", async () => {
        const { svc, stripe } = build(order({ stripeSessionId: "cs_old" }), {
            retrieve: jest.fn().mockResolvedValue({ status: "expired", url: null }),
        });
        const out = await resume(svc);
        expect(out.checkoutUrl).toBe("https://checkout.stripe.com/c/pay/cs_new");
        expect(stripe.checkout.sessions.create).toHaveBeenCalledTimes(1);
    });

    it("is replaced when Stripe no longer knows about it", async () => {
        const { svc, stripe } = build(order({ stripeSessionId: "cs_gone" }), {
            retrieve: jest.fn().mockRejectedValue(new Error("No such session")),
        });
        await expect(resume(svc)).resolves.toMatchObject({ checkoutUrl: expect.stringContaining("cs_new") });
        expect(stripe.checkout.sessions.create).toHaveBeenCalledTimes(1);
    });

    it("is replaced when it is open but carries no URL", async () => {
        const { svc, stripe } = build(order({ stripeSessionId: "cs_weird" }), {
            retrieve: jest.fn().mockResolvedValue({ status: "open", url: null }),
        });
        await resume(svc);
        expect(stripe.checkout.sessions.create).toHaveBeenCalledTimes(1);
    });

    it("is not even looked up when the order has no session id", async () => {
        const { svc, stripe } = build(order({ stripeSessionId: null }));
        await resume(svc);
        expect(stripe.checkout.sessions.retrieve).not.toHaveBeenCalled();
    });
});

describe("what it reports back", () => {
    it("returns the order number and total as numbers the page can show", async () => {
        const { svc } = build(order({ total: "40.99" }));
        await expect(resume(svc)).resolves.toEqual({
            checkoutUrl: "https://checkout.stripe.com/c/pay/cs_new",
            orderNumber: "VD-ABC123",
            total: 40.99,
        });
    });
});
