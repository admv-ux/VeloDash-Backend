import {
    bufferedPrice,
    DEFAULT_PRICE_BUFFER_PERCENT,
    MAX_PRODUCTS_PER_IMPORT,
    parsePrice,
    normaliseApifyRows,
    CatalogueImportService,
} from "../src/services/catalogue-import-service";
import { FulfillmentType, MerchantVerificationStatus } from "../src/models/merchant-profile";

/**
 * The price buffer is the margin that covers the drift between what a scrape
 * saw on a shelf and what the store charges when we actually buy it. Getting
 * it wrong is a loss on every order, so the arithmetic is pinned here.
 */

describe("bufferedPrice", () => {
    it("adds the buffer", () => {
        expect(bufferedPrice(100, 7)).toBe(107);
    });

    it("covers the brief's 6 to 8 percent range", () => {
        expect(bufferedPrice(10, 6)).toBe(10.6);
        expect(bufferedPrice(10, 8)).toBe(10.8);
    });

    it("defaults to the midpoint of that range", () => {
        expect(DEFAULT_PRICE_BUFFER_PERCENT).toBeGreaterThanOrEqual(6);
        expect(DEFAULT_PRICE_BUFFER_PERCENT).toBeLessThanOrEqual(8);
    });

    it("rounds UP, never down", () => {
        // 4.99 * 1.07 = 5.3393, which must not become 5.33: rounding down
        // means the buffer sometimes fails to cover what it exists for.
        expect(bufferedPrice(4.99, 7)).toBe(5.34);
    });

    it("always returns at least the shelf price", () => {
        for (const shelf of [0.01, 0.99, 1, 3.33, 12.5, 199.99, 1000]) {
            expect(bufferedPrice(shelf, DEFAULT_PRICE_BUFFER_PERCENT))
                .toBeGreaterThanOrEqual(shelf);
        }
    });

    it("gives a clean two-decimal figure", () => {
        for (const shelf of [1.11, 2.37, 7.77, 13.49, 88.88]) {
            const price = bufferedPrice(shelf, 7);
            expect(Number(price.toFixed(2))).toBe(price);
        }
    });

    it("is a no-op at zero percent", () => {
        expect(bufferedPrice(12.34, 0)).toBe(12.34);
    });

    it("handles a cheap item without collapsing to zero", () => {
        expect(bufferedPrice(0.01, 7)).toBeGreaterThan(0);
    });
});

describe("import limits", () => {
    it("caps a single run well above the brief's 100-200 but below a whole site", () => {
        expect(MAX_PRODUCTS_PER_IMPORT).toBeGreaterThanOrEqual(200);
        expect(MAX_PRODUCTS_PER_IMPORT).toBeLessThanOrEqual(2000);
    });
});

/**
 * The field guessing. Every actor names its columns differently, and the
 * failure that matters is not a rejected row but an item listed at a price
 * nobody read: "1,299" taken for one and a bit, a sale price ignored in
 * favour of the struck-through one. These pin the readings.
 */

describe("parsePrice", () => {
    it("reads a plain number", () => {
        expect(parsePrice(12.99)).toBe(12.99);
    });

    it("strips a currency symbol", () => {
        expect(parsePrice("$12.99")).toBe(12.99);
        expect(parsePrice("GH₵ 8.50")).toBe(8.5);
    });

    it("drops a thousands separator rather than reading it as a decimal", () => {
        expect(parsePrice("1,299")).toBe(1299);
        expect(parsePrice("$1,299.00")).toBe(1299);
    });

    it("treats a European decimal comma as a decimal point", () => {
        expect(parsePrice("12,99")).toBe(12.99);
    });

    it("unwraps a price object", () => {
        expect(parsePrice({ value: 4.5 })).toBe(4.5);
        expect(parsePrice({ amount: "$4.50" })).toBe(4.5);
    });

    it("refuses to guess at something unreadable", () => {
        expect(parsePrice("call for price")).toBeNull();
        expect(parsePrice(null)).toBeNull();
        expect(parsePrice(undefined)).toBeNull();
        expect(parsePrice({})).toBeNull();
        expect(parsePrice(Number.NaN)).toBeNull();
    });
});

describe("normaliseApifyRows", () => {
    it("reads the shape a grocery actor emits", () => {
        const { products, rejected } = normaliseApifyRows([
            {
                id: "pub-1",
                title: "Bananas, per lb",
                price: "$0.69",
                image: "https://x/banana.jpg",
                department: "Produce",
            },
        ]);
        expect(rejected).toHaveLength(0);
        expect(products).toEqual([{
            externalId: "pub-1",
            name: "Bananas, per lb",
            price: 0.69,
            description: null,
            imageUrl: "https://x/banana.jpg",
            category: "Produce",
            inStock: true,
        }]);
    });

    it("reads the snake_case shape another actor emits", () => {
        const { products } = normaliseApifyRows([
            { product_id: "w-9", product_name: "Milk", final_price: 3.49, category_name: "Dairy" },
        ]);
        expect(products[0]).toMatchObject({ externalId: "w-9", name: "Milk", price: 3.49, category: "Dairy" });
    });

    it("takes the first image when the actor gives an array", () => {
        const { products } = normaliseApifyRows([
            { id: "a", name: "Bread", price: 2, images: ["one.jpg", "two.jpg"] },
        ]);
        expect(products[0].imageUrl).toBe("one.jpg");
    });

    it("unwraps the items envelope", () => {
        const { products } = normaliseApifyRows({
            items: [{ id: "a", name: "Eggs", price: 4 }],
        });
        expect(products).toHaveLength(1);
    });

    it("treats a missing stock flag as on the shelf", () => {
        const { products } = normaliseApifyRows([{ id: "a", name: "Rice", price: 9 }]);
        expect(products[0].inStock).toBe(true);
    });

    it("honours an explicit out of stock, including the string form", () => {
        const { products } = normaliseApifyRows([
            { id: "a", name: "Rice", price: 9, inStock: false },
            { id: "b", name: "Beans", price: 8, available: "false" },
        ]);
        expect(products[0].inStock).toBe(false);
        expect(products[1].inStock).toBe(false);
    });

    it("rejects rather than imports when a field cannot be read", () => {
        const { products, rejected } = normaliseApifyRows([
            { id: "a", price: 1 },                       // no name
            { id: "b", name: "Thing" },                  // no price
            { name: "Nameless price", price: 1 },        // no id
            { id: "d", name: "Free sample", price: 0 },  // not a sellable price
            "not an object",
        ]);
        expect(products).toHaveLength(0);
        expect(rejected.map((r) => r.row)).toEqual([1, 2, 3, 4, 5]);
        expect(rejected[0].reason).toMatch(/name/);
        expect(rejected[1].reason).toMatch(/price/);
        expect(rejected[2].reason).toMatch(/id/);
    });

    it("keeps the good rows when some are bad", () => {
        const { products, rejected } = normaliseApifyRows([
            { id: "a", name: "Good", price: 1 },
            { id: "b", name: "Bad" },
            { id: "c", name: "Also good", price: 2 },
        ]);
        expect(products.map((p) => p.name)).toEqual(["Good", "Also good"]);
        expect(rejected).toHaveLength(1);
        expect(rejected[0].row).toBe(2);
    });

    it("refuses an export that is not a list at all", () => {
        expect(() => normaliseApifyRows({ run: "ok" })).toThrow(/must be/);
        expect(() => normaliseApifyRows("nope")).toThrow(/must be/);
    });

    it("gives an empty result for an empty export rather than throwing", () => {
        expect(normaliseApifyRows([])).toEqual({ products: [], rejected: [] });
    });
});

/**
 * The dry run. The admin screen leans on it entirely: if it ever wrote
 * something, an operator checking a file would be changing the catalogue
 * without knowing it.
 */

describe("importStore", () => {
    const makeService = (existingProducts: any[] = []) => {
        const svc = new CatalogueImportService();
        const profile = {
            userId: "store-1",
            status: MerchantVerificationStatus.PENDING,
            fulfillmentType: FulfillmentType.MERCHANT_DIRECT,
            storeZipCode: null,
            storePickupAddress: null,
        };
        const productRepo = {
            find: jest.fn().mockResolvedValue(existingProducts),
            save: jest.fn(async (p: any) => p),
            create: jest.fn((p: any) => p),
        };
        const merchantProfileRepo = {
            findOne: jest.fn().mockResolvedValue(profile),
            save: jest.fn(async (p: any) => p),
        };
        (svc as any).productRepo = productRepo;
        (svc as any).merchantProfileRepo = merchantProfileRepo;
        return { svc, profile, productRepo, merchantProfileRepo };
    };

    const rows = [
        { id: "a", name: "Bananas", price: "$0.69" },
        { id: "b", name: "Milk", price: 3.49 },
    ];

    const base = { merchantId: "store-1", storeZipCode: "32810", priceBufferPercent: 7 };

    it("writes absolutely nothing on a dry run", async () => {
        const { svc, productRepo, merchantProfileRepo } = makeService();
        const result = await svc.importStore({ ...base, rows, dryRun: true });

        expect(productRepo.save).not.toHaveBeenCalled();
        expect(merchantProfileRepo.save).not.toHaveBeenCalled();
        expect(result.dryRun).toBe(true);
    });

    it("reports what a dry run would do", async () => {
        const { svc } = makeService();
        const result = await svc.importStore({ ...base, rows, dryRun: true });

        expect(result.created).toBe(2);
        expect(result.updated).toBe(0);
        expect(result.sample).toEqual([
            { name: "Bananas", shelfPrice: 0.69, listedPrice: 0.74 },
            { name: "Milk", shelfPrice: 3.49, listedPrice: 3.74 },
        ]);
    });

    it("counts a re-import as an update, not a second listing", async () => {
        const { svc } = makeService([{ id: "p1", tags: ["ext:a"], name: "Bananas" }]);
        const result = await svc.importStore({ ...base, rows, dryRun: true });

        expect(result.updated).toBe(1);
        expect(result.created).toBe(1);
    });

    it("carries unreadable rows into the result as skips", async () => {
        const { svc } = makeService();
        const result = await svc.importStore({
            ...base,
            rows: [...rows, { id: "c", name: "Mystery" }],
            dryRun: true,
        });

        expect(result.created).toBe(2);
        expect(result.skipped).toHaveLength(1);
        expect(result.skipped[0].reason).toMatch(/price/);
    });

    it("samples at most five items however long the file is", async () => {
        const many = Array.from({ length: 30 }, (_, i) => ({
            id: `x${i}`, name: `Item ${i}`, price: 1 + i,
        }));
        const { svc } = makeService();
        const result = await svc.importStore({ ...base, rows: many, dryRun: true });

        expect(result.created).toBe(30);
        expect(result.sample).toHaveLength(5);
    });

    it("tags the store and saves the items on a real run", async () => {
        const { svc, profile, productRepo, merchantProfileRepo } = makeService();
        const result = await svc.importStore({
            ...base, rows, storeAddress: "1 Main St",
        });

        expect(merchantProfileRepo.save).toHaveBeenCalledTimes(1);
        expect(profile.fulfillmentType).toBe(FulfillmentType.CONCIERGE_PICKUP);
        expect(profile.storeZipCode).toBe("32810");
        expect(profile.storePickupAddress).toBe("1 Main St");
        // These stores have no application to approve, so the import approves
        // them; without it the catalogue lands and never appears.
        expect(profile.status).toBe(MerchantVerificationStatus.APPROVED);
        expect(productRepo.save).toHaveBeenCalledTimes(2);
        expect(result.created).toBe(2);
        expect(result.dryRun).toBeUndefined();
    });

    it("applies the buffer to what it saves, not just to the sample", async () => {
        const { svc, productRepo } = makeService();
        await svc.importStore({ ...base, rows: [rows[0]] });

        expect(productRepo.save).toHaveBeenCalledWith(
            expect.objectContaining({ name: "Bananas", price: 0.74 }),
        );
    });

    it("refuses a run with no store zip, which is what dispatch matches on", async () => {
        const { svc } = makeService();
        await expect(svc.importStore({ ...base, storeZipCode: "  ", rows }))
            .rejects.toThrow(/storeZipCode is required/);
    });

    it("refuses a buffer outside nought to a hundred percent", async () => {
        const { svc } = makeService();
        await expect(svc.importStore({ ...base, priceBufferPercent: -1, rows }))
            .rejects.toThrow(/must be between/);
        await expect(svc.importStore({ ...base, priceBufferPercent: 101, rows }))
            .rejects.toThrow(/must be between/);
    });

    it("refuses a run longer than the cap", async () => {
        const many = Array.from({ length: MAX_PRODUCTS_PER_IMPORT + 1 }, (_, i) => ({
            id: `x${i}`, name: `Item ${i}`, price: 1,
        }));
        const { svc } = makeService();
        await expect(svc.importStore({ ...base, rows: many }))
            .rejects.toThrow(/Too many products/);
    });

    it("refuses when nothing in the file could be read", async () => {
        const { svc } = makeService();
        await expect(svc.importStore({ ...base, rows: [{ junk: true }] }))
            .rejects.toThrow(/No products to import/);
    });

    it("refuses a store that does not exist", async () => {
        const { svc, merchantProfileRepo } = makeService();
        merchantProfileRepo.findOne.mockResolvedValue(null);
        await expect(svc.importStore({ ...base, rows }))
            .rejects.toThrow(/Store not found/);
    });

    it("still accepts products already in our shape", async () => {
        const { svc, productRepo } = makeService();
        const result = await svc.importStore({
            ...base,
            products: [{ externalId: "z", name: "Direct", price: 10 }],
        });
        expect(result.created).toBe(1);
        expect(productRepo.save).toHaveBeenCalledWith(
            expect.objectContaining({ name: "Direct", price: 10.7 }),
        );
    });
});
