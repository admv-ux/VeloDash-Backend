import {
    bufferedPrice,
    strippedPrice,
    DEFAULT_AGGREGATOR_DISCOUNT_PERCENT,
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

describe("strippedPrice", () => {
    it("takes the aggregator's markup off", () => {
        expect(strippedPrice(11.5, 15)).toBe(9.78);
    });

    it("leaves a price alone at zero, which is what a direct scrape uses", () => {
        expect(strippedPrice(7.99, 0)).toBe(7.99);
        expect(strippedPrice(7.99, -5)).toBe(7.99);
    });

    it("lands under the counter price rather than over it", () => {
        // 10.00 marked up 15% is 11.50; stripping 15% gives 9.78, not 10.00.
        // Under is the safe side: the buffer goes on afterwards.
        const counter = 10;
        const menu = counter * 1.15;
        expect(strippedPrice(menu, 15)).toBeLessThan(counter);
    });

    it("settles the floating point rather than carrying it", () => {
        // 7.99 * 0.85 is 6.7915000000000005 in binary.
        expect(strippedPrice(7.99, 15)).toBe(6.79);
    });

    it("never returns nothing, however deep the discount", () => {
        expect(strippedPrice(0.5, 99)).toBeGreaterThan(0);
    });

    it("still ends above the counter once the buffer goes back on", () => {
        // The whole point of doing both: an aggregator menu must not list
        // below what the branch will charge us at the till.
        const counter = 8.49;
        const menu = Number((counter * 1.15).toFixed(2));
        const stripped = strippedPrice(menu, DEFAULT_AGGREGATOR_DISCOUNT_PERCENT);
        expect(bufferedPrice(stripped, DEFAULT_PRICE_BUFFER_PERCENT)).toBeGreaterThanOrEqual(counter);
    });

    it("prices a stripped menu below the untouched one", () => {
        const menu = 13.79;
        expect(bufferedPrice(strippedPrice(menu, 15), 7)).toBeLessThan(bufferedPrice(menu, 7));
    });
});

describe("bufferedPrice", () => {
    it("rounds up to the next .99", () => {
        // The brief's formula: ceil(price * (1 + buffer)) - 0.01.
        expect(bufferedPrice(4.99, 7)).toBe(5.99);
        expect(bufferedPrice(12.49, 7)).toBe(13.99);
        expect(bufferedPrice(3.49, 7)).toBe(3.99);
    });

    it("always ends in .99 once a buffer is applied", () => {
        for (const shelf of [0.69, 1.25, 4.99, 12.34, 29.99, 149.5, 999.01]) {
            expect(bufferedPrice(shelf, 7) % 1).toBeCloseTo(0.99, 10);
        }
    });

    it("covers the brief's 6 to 8 percent range", () => {
        for (const buffer of [6, 7, 8]) {
            const price = bufferedPrice(10, buffer);
            expect(price).toBe(10.99);
            expect(price).toBeGreaterThan(10);
        }
    });

    it("defaults to the midpoint of that range", () => {
        expect(DEFAULT_PRICE_BUFFER_PERCENT).toBeGreaterThanOrEqual(6);
        expect(DEFAULT_PRICE_BUFFER_PERCENT).toBeLessThanOrEqual(8);
    });

    it("clears a whole dollar when the buffer crosses one", () => {
        // 12.99 * 1.07 = 13.8993, so the next .99 is 13.99, not 14.99: the
        // rounding goes to the NEXT dollar boundary, never past it.
        expect(bufferedPrice(12.99, 7)).toBe(13.99);
        expect(bufferedPrice(13.99, 7)).toBe(14.99);
    });

    it("does not pay a whole dollar for floating point noise", () => {
        // 50 * 1.10 is 55.00000000000001 in binary. Ceiling that unsettled
        // lands on 56 and lists the item at 55.99 instead of 54.99. Rounding
        // to dollars makes this mistake cost a dollar, not a cent.
        expect(bufferedPrice(50, 10)).toBe(54.99);
        expect(bufferedPrice(90, 10)).toBe(98.99);
        expect(bufferedPrice(100, 10)).toBe(109.99);
        expect(bufferedPrice(170, 10)).toBe(186.99);
    });

    it("never lists below the shelf price", () => {
        // The .99 is a rounding style, not a licence to charge less than we
        // pay. A buffered price landing exactly on a dollar would otherwise
        // come back a cent under it.
        for (const shelf of [0.01, 0.99, 1, 3.33, 10, 12.5, 50, 199.99, 1000]) {
            for (const buffer of [0, 0.1, 1, 6, 7, 8, 20]) {
                expect(bufferedPrice(shelf, buffer)).toBeGreaterThanOrEqual(shelf);
            }
        }
    });

    it("gives a clean two-decimal figure", () => {
        for (const shelf of [1.11, 2.37, 7.77, 13.49, 88.88]) {
            const price = bufferedPrice(shelf, 7);
            expect(Number(price.toFixed(2))).toBe(price);
        }
    });

    it("is a no-op at zero percent", () => {
        // Switching the buffer off has to mean the shelf price, not a
        // rounding style. Otherwise turning it off still moves 12.34 to
        // 12.99, which is the opposite of what switching it off reads as.
        expect(bufferedPrice(12.34, 0)).toBe(12.34);
        expect(bufferedPrice(10, 0)).toBe(10);
        expect(bufferedPrice(0.69, 0)).toBe(0.69);
    });

    it("handles a cheap item without collapsing to zero", () => {
        expect(bufferedPrice(0.01, 7)).toBe(0.99);
        expect(bufferedPrice(0.69, 7)).toBe(0.99);
    });

    it("is monotonic: a dearer shelf is never a cheaper listing", () => {
        let previous = 0;
        for (let cents = 1; cents <= 5000; cents += 1) {
            const price = bufferedPrice(cents / 100, 7);
            expect(price).toBeGreaterThanOrEqual(previous);
            previous = price;
        }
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
            stock: null,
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
            {
                id: "a", name: "Bread", price: 2,
                images: ["https://cdn.x/one.jpg", "https://cdn.x/two.jpg"],
            },
        ]);
        expect(products[0].imageUrl).toBe("https://cdn.x/one.jpg");
    });

    it("ignores an image field that is a page rather than a picture", () => {
        // A relative name or a bare domain cannot be rendered by the app, so
        // storing it only buys a grey box with no stated reason.
        const { products } = normaliseApifyRows([
            { id: "a", name: "Bread", price: 2, images: ["one.jpg"], image: "https://cvs.com" },
        ]);
        expect(products[0].imageUrl).toBeNull();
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

    it("strips an aggregator markup before the buffer, and says so", async () => {
        const { svc } = makeService();
        const result = await svc.importStore({
            ...base,
            rows: [{ id: "c", name: "Burrito", price: 13.79 }],
            aggregatorDiscountPercent: 15,
            dryRun: true,
        });
        expect(result.aggregatorDiscountPercent).toBe(15);
        const [item] = result.sample!;
        expect(item.sourcePrice).toBe(13.79);
        expect(item.shelfPrice).toBe(11.72);
        expect(item.listedPrice).toBeLessThan(13.79);
    });

    it("defaults to taking nothing off, so a direct scrape is untouched", async () => {
        const { svc } = makeService();
        const result = await svc.importStore({ ...base, rows, dryRun: true });
        expect(result.aggregatorDiscountPercent).toBe(0);
        expect(result.sample![0].sourcePrice).toBe(result.sample![0].shelfPrice);
    });

    it("refuses a discount that would wipe the price out", async () => {
        const { svc } = makeService();
        await expect(
            svc.importStore({ ...base, rows, aggregatorDiscountPercent: 100 }),
        ).rejects.toThrow(/aggregatorDiscountPercent/);
    });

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
            { name: "Bananas", sourcePrice: 0.69, shelfPrice: 0.69, listedPrice: 0.99 },
            { name: "Milk", sourcePrice: 3.49, shelfPrice: 3.49, listedPrice: 3.99 },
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
            expect.objectContaining({ name: "Bananas", price: 0.99 }),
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
            expect.objectContaining({ name: "Direct", price: 10.99 }),
        );
    });
});
