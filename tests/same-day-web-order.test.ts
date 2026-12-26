import { SameDayOrderService, SameDayError } from "../src/services/shop/same-day-order-service";
import { OrderStatus } from "../src/models/order";
import { FulfillmentType } from "../src/models/merchant-profile";
import { conciergeService } from "../src/services/concierge-service";

/**
 * Ordering Same Day from the website.
 *
 * The site could only ever say that Same Day exists and then send somebody
 * to an app store, which is a wall in the middle of a working checkout.
 * What matters in here is that the website reuses the app's checkout rather
 * than growing a second one: a second pricing path is a second set of
 * numbers and one of them would be wrong. These tests pin the guards that
 * stand in front of that call, because everything past it is the app's.
 */

const CONCIERGE_STORE = {
    userId: "store1",
    businessName: "Walmart - 32702 (S Orange Blossom Trail)",
    fulfillmentType: FulfillmentType.CONCIERGE_PICKUP,
    conciergeChainSlug: "walmart",
    conciergeTier: "grocery_retail",
    storeZipCode: "32702",
    conciergePausedUntil: null,
    logoUrl: null,
};

const good = {
    storeId: "store1",
    lines: [{ productId: "p1", quantity: 2 }],
    contact: { name: "Ama Mensah", email: "ama@example.com", phone: "+14075550100" },
    deliveryAddress: "100 Main St, Apopka FL",
    deliveryLat: 28.67,
    deliveryLng: -81.5,
    windowStart: new Date(Date.now() + 3 * 3600_000).toISOString(),
    windowEnd: new Date(Date.now() + 5 * 3600_000).toISOString(),
};

/** A service with its repositories replaced, and nothing reaching a database. */
function build(over: { store?: any; areas?: any[] } = {}) {
    const svc = new SameDayOrderService() as any;
    svc.merchantProfileRepo = {
        findOne: jest.fn(async ({ where }: any) =>
            where.userId === (over.store ?? CONCIERGE_STORE).userId ? (over.store ?? CONCIERGE_STORE) : null,
        ),
        find: jest.fn().mockResolvedValue([over.store ?? CONCIERGE_STORE]),
    };
    jest.spyOn(conciergeService, "serviceAreas").mockResolvedValue(
        (over.areas ?? [{ city: "Orlando", state: "FL", zips: ["32702"] }]) as any,
    );
    jest.spyOn(conciergeService, "chainLogoMap").mockResolvedValue({});
    svc.productRepo = { count: jest.fn().mockResolvedValue(12) };
    svc.userRepo = {
        findOne: jest.fn().mockResolvedValue({ id: "cust1" }),
        create: jest.fn((u: any) => u),
        save: jest.fn(async (u: any) => u),
    };
    svc.buyerProfileRepo = {
        findOne: jest.fn().mockResolvedValue({ userId: "cust1", fullName: "Ama Mensah" }),
        create: jest.fn((r: any) => r),
        save: jest.fn(async (r: any) => r),
    };
    svc.cartService = {
        clearCart: jest.fn().mockResolvedValue(undefined),
        addItem: jest.fn().mockResolvedValue(undefined),
        getCartForCheckout: jest.fn().mockResolvedValue({
            merchantId: "store1",
            items: [{ productId: "p1", quantity: 2 }],
        }),
    };
    svc.orderService = {
        checkout: jest.fn().mockResolvedValue({
            order: { id: "o1", orderNumber: "VD-1", totalAmount: 42.5, currency: "USD" },
            payment: { authorizationUrl: "https://checkout.stripe.com/c/pay/cs_test_1" },
        }),
    };
    return svc as SameDayOrderService & Record<string, any>;
}

afterEach(() => jest.restoreAllMocks());

describe("checkout guards", () => {
    it("places the order through the app's own checkout, never its own", async () => {
        const svc = build();
        const out = await svc.checkout(good as any);

        expect(out.orderId).toBe("o1");
        expect(out.checkoutUrl).toContain("checkout.stripe.com");
        expect((svc as any).orderService.checkout).toHaveBeenCalledTimes(1);
    });

    it("asks for Stripe hosted checkout, not the app's gateway redirect", async () => {
        const svc = build();
        await svc.checkout(good as any);

        const input = (svc as any).orderService.checkout.mock.calls[0][1];
        expect(input.hostedCheckout.successUrl).toContain("{CHECKOUT_SESSION_ID}");
        expect(input.paymentMethod).toBe("card");
    });

    it("carries the window and the substitution answer into the order", async () => {
        const svc = build();
        await svc.checkout({ ...good, substitutionPreference: "refund" } as any);

        const input = (svc as any).orderService.checkout.mock.calls[0][1];
        expect(input.deliveryWindowStart).toBe(new Date(good.windowStart).toISOString());
        expect(input.substitutionPreference).toBe("refund");
    });

    it("defaults to substituting when the shopper said nothing", async () => {
        const svc = build();
        await svc.checkout(good as any);
        expect((svc as any).orderService.checkout.mock.calls[0][1].substitutionPreference)
            .toBe("substitute");
    });

    it("refuses an address with no coordinates, which no driver could be sent to", async () => {
        const svc = build();
        await expect(svc.checkout({ ...good, deliveryLat: 0, deliveryLng: 0 } as any))
            .rejects.toThrow(/Pick your address from the suggestions/);
    });

    it("refuses a basket with no phone number on it", async () => {
        const svc = build();
        await expect(svc.checkout({
            ...good, contact: { ...good.contact, phone: "12" },
        } as any)).rejects.toThrow(/phone number is needed/);
    });

    it("refuses an email that is not one", async () => {
        const svc = build();
        await expect(svc.checkout({
            ...good, contact: { ...good.contact, email: "ama@" },
        } as any)).rejects.toThrow(/does not look right/);
    });

    it("refuses an empty basket, and the same item listed twice", async () => {
        const svc = build();
        await expect(svc.checkout({ ...good, lines: [] } as any))
            .rejects.toThrow(/basket is empty/);
        await expect(svc.checkout({
            ...good,
            lines: [{ productId: "p1", quantity: 1 }, { productId: "p1", quantity: 1 }],
        } as any)).rejects.toThrow(/in the basket twice/);
    });

    it("refuses a quantity that is not a sane one", async () => {
        const svc = build();
        for (const quantity of [0, -3, 999, Number.NaN]) {
            await expect(svc.checkout({
                ...good, lines: [{ productId: "p1", quantity }],
            } as any)).rejects.toThrow(/Quantities run from/);
        }
    });

    it("refuses a shop outside the zips we actually work", async () => {
        const svc = build({ areas: [{ city: "Chicago", state: "IL", zips: ["60602"] }] });
        await expect(svc.checkout(good as any))
            .rejects.toThrow(/not taking Same Day orders/);
    });

    it("refuses a shop that is not a concierge one at all", async () => {
        const svc = build({
            store: { ...CONCIERGE_STORE, fulfillmentType: FulfillmentType.MERCHANT_DIRECT },
        });
        await expect(svc.checkout(good as any)).rejects.toThrow(/not available/);
    });

    it("refuses a cart holding another shop's items, so nothing is bought at the wrong counter", async () => {
        const svc = build();
        (svc as any).cartService.getCartForCheckout = jest.fn().mockResolvedValue({
            merchantId: "someone-else", items: [{ productId: "p1", quantity: 1 }],
        });
        await expect(svc.checkout(good as any)).rejects.toThrow(/not all from this shop/);
        expect((svc as any).cartService.clearCart).toHaveBeenCalled();
    });

    it("works for somebody who has never had a cart", async () => {
        // Which is every single person ordering from the website for the
        // first time. clearCart throws "Cart not found" for them, and the
        // very first call in the checkout is a clearCart, so this threw on
        // every real first order until it was caught.
        const svc = build();
        (svc as any).cartService.clearCart = jest.fn().mockRejectedValue(new Error("Cart not found"));
        const out = await svc.checkout(good as any);
        expect(out.orderId).toBe("o1");
    });

    it("still reports a cart failure that is not an absent cart", async () => {
        const svc = build();
        (svc as any).cartService.clearCart = jest.fn().mockRejectedValue(new Error("database is on fire"));
        await expect(svc.checkout(good as any)).rejects.toThrow(/database is on fire/);
    });

    it("empties the cart when the app's checkout refuses the order", async () => {
        const svc = build();
        (svc as any).orderService.checkout = jest.fn().mockRejectedValue(
            new Error("That delivery window is no longer available. Please pick another."),
        );
        await expect(svc.checkout(good as any)).rejects.toThrow(/no longer available/);
        // Twice: once before filling it, once on the way out.
        expect((svc as any).cartService.clearCart).toHaveBeenCalledTimes(2);
    });

    it("says so rather than returning a dead link when Stripe gives no page", async () => {
        const svc = build();
        (svc as any).orderService.checkout = jest.fn().mockResolvedValue({
            order: { id: "o1", orderNumber: "VD-1", totalAmount: 1, currency: "USD" },
            payment: { authorizationUrl: null },
        });
        await expect(svc.checkout(good as any)).rejects.toThrow(/Could not open a payment page/);
    });
});

describe("stores", () => {
    it("leaves out a shop with an empty shelf", async () => {
        const svc = build();
        (svc as any).productRepo.count = jest.fn().mockResolvedValue(0);
        expect(await svc.stores("32702")).toEqual([]);
    });

    it("leaves out a paused branch and one with no chain behind it", async () => {
        const paused = build({
            store: { ...CONCIERGE_STORE, conciergePausedUntil: new Date(Date.now() + 86400_000) },
        });
        expect(await paused.stores("32702")).toEqual([]);

        const chainless = build({ store: { ...CONCIERGE_STORE, conciergeChainSlug: null } });
        expect(await chainless.stores("32702")).toEqual([]);
    });

    it("answers nothing for a zip we do not work", async () => {
        const svc = build({ areas: [{ city: "Chicago", state: "IL", zips: ["60602"] }] });
        expect(await svc.stores("32702")).toEqual([]);
    });
});

describe("shelf", () => {
    /** A query builder that answers with the rows it was handed. */
    function withProducts(svc: any, rows: any[]) {
        const qb: any = {
            where: () => qb,
            andWhere: () => qb,
            orderBy: () => qb,
            addOrderBy: () => qb,
            skip: () => qb,
            take: () => qb,
            getManyAndCount: async () => [rows, rows.length],
        };
        svc.productRepo.createQueryBuilder = () => qb;
        return svc;
    }

    it("carries the storefront's own sign", async () => {
        const svc = withProducts(
            build({ store: { ...CONCIERGE_STORE, logoUrl: "https://cdn.example.com/branch.png" } }),
            [],
        );
        const out: any = await svc.shelf("store1");
        expect(out.store.logoUrl).toBe("https://cdn.example.com/branch.png");
    });

    it("falls back to the chain's sign when the branch has none of its own", async () => {
        const svc = withProducts(build(), []);
        jest.spyOn(conciergeService, "chainLogoMap").mockResolvedValue({
            walmart: "https://cdn.example.com/walmart.png",
        } as any);
        const out: any = await svc.shelf("store1");
        expect(out.store.logoUrl).toBe("https://cdn.example.com/walmart.png");
    });

    it("gives null rather than a broken frame when neither has one", async () => {
        const svc = withProducts(build(), []);
        const out: any = await svc.shelf("store1");
        expect(out.store.logoUrl).toBeNull();
    });

    it("tells the shopper the minimum before they fill anything in", async () => {
        const svc = withProducts(build(), []);
        const out: any = await svc.shelf("store1");
        expect(out.store.minimumOrder).toBeGreaterThan(0);
    });
});

describe("publicOrder", () => {
    const wireOrder = (over: any = {}) => {
        const svc = build();
        (svc as any).orderRepo = {
            findOne: jest.fn().mockResolvedValue({
                id: "o1",
                orderNumber: "VD-1",
                status: OrderStatus.ORDERED_AWAITING_PREP,
                totalAmount: 42.5,
                currency: "USD",
                items: [{}, {}],
                storeZipCode: "32702",
                deliveryWindowStart: new Date("2026-12-26T18:00:00Z"),
                deliveryWindowEnd: new Date("2026-12-26T20:00:00Z"),
                deliveryAddress: "100 Main St",
                createdAt: new Date("2026-12-26T15:00:00Z"),
                merchant: { merchantProfile: { businessName: "Walmart" } },
                conciergeConfirmationCode: "ABC123",
                conciergeStaffNote: "used the second login",
                ...over,
            }),
        };
        return svc;
    };

    it("tells the shopper what is happening in their own words", async () => {
        const out = await wireOrder().publicOrder("o1");
        expect(out?.statusLabel).toBe("Bought. The shop is packing it");
        expect(out?.paid).toBe(true);
    });

    it("carries nothing from the desk: no confirmation number, no staff note", async () => {
        const out: any = await wireOrder().publicOrder("o1");
        expect(JSON.stringify(out)).not.toContain("ABC123");
        expect(JSON.stringify(out)).not.toContain("second login");
    });

    it("says an unpaid order is unpaid", async () => {
        const out = await wireOrder({ status: OrderStatus.AWAITING_PAYMENT }).publicOrder("o1");
        expect(out?.paid).toBe(false);
    });

    it("gives nothing for an order that is not a concierge one", async () => {
        const out = await wireOrder({ storeZipCode: null }).publicOrder("o1");
        expect(out).toBeNull();
    });
});

describe("orderForSession", () => {
    it("ignores anything that is not a Stripe session id", async () => {
        const svc = build();
        expect(await svc.orderForSession("o1")).toBeNull();
        expect(await svc.orderForSession("")).toBeNull();
    });
});

describe("SameDayError", () => {
    it("carries the status code the route should answer with", () => {
        expect(new SameDayError("nope").statusCode).toBe(400);
        expect(new SameDayError("gone", 404).statusCode).toBe(404);
    });
});
