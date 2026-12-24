import {
    ConciergeService,
    chainItemKey,
    itemImageKey,
} from "../src/services/concierge-service";

/**
 * A scraped menu almost never carries a usable photo, and a Big Mac is the
 * same Big Mac in Apopka and in Burbank. The picture therefore belongs to the
 * item and not to the storefront: set once, used by every branch that sells
 * it, which is the whole point of the library.
 */

describe("itemImageKey", () => {
    it("treats the dozen spellings of one item as one item", () => {
        const same = ["Big Mac", "BIG MAC", "Big Mac®", "  big   mac  ", "Big-Mac"];
        expect(new Set(same.map(itemImageKey)).size).toBe(1);
        expect(itemImageKey("Big Mac®")).toBe("big mac");
    });

    it("does not run two different items together", () => {
        expect(itemImageKey("Big Mac")).not.toBe(itemImageKey("Big Mac Meal"));
        expect(itemImageKey("Whopper")).not.toBe(itemImageKey("Whopper Jr"));
    });

    it("gives nothing for nothing", () => {
        expect(itemImageKey("")).toBe("");
        expect(itemImageKey(null)).toBe("");
        expect(itemImageKey("   ®  ")).toBe("");
    });
});

describe("chainItemKey", () => {
    it("files a chain's own picture under the chain", () => {
        expect(chainItemKey("mcdonalds", "Big Mac")).toBe("mcdonalds/big mac");
    });

    it("files a picture any chain may use under a star", () => {
        expect(chainItemKey(null, "Coca-Cola 12 Pack")).toBe("*/coca cola 12 pack");
        expect(chainItemKey("", "Coca-Cola 12 Pack")).toBe("*/coca cola 12 pack");
    });
});

describe("picking an item's picture", () => {
    const map = {
        "mcdonalds/big mac": "https://x/bigmac.jpg",
        "*/coca cola 12 pack": "https://x/coke.jpg",
        "walmart/coca cola 12 pack": "https://x/walmart-coke.jpg",
        "burger king/blank": "   ",
    };
    const pick = (chain: string | null, name: string) =>
        ConciergeService.pickItemImage(map, chain, name);

    it("uses one picture for every branch of the chain", () => {
        // The same call is what each of five McDonald's storefronts makes.
        expect(pick("mcdonalds", "Big Mac")).toBe("https://x/bigmac.jpg");
        expect(pick("mcdonalds", "BIG MAC®")).toBe("https://x/bigmac.jpg");
    });

    it("falls back to the picture any chain may use", () => {
        expect(pick("taco_bell", "Coca-Cola 12 Pack")).toBe("https://x/coke.jpg");
    });

    it("prefers the chain's own over the shared one", () => {
        expect(pick("walmart", "Coca-Cola 12 Pack")).toBe("https://x/walmart-coke.jpg");
    });

    it("does not lend one chain's picture to another", () => {
        expect(pick("burger_king", "Big Mac")).toBeNull();
    });

    it("gives null for a blank entry and for an item nobody filed", () => {
        expect(pick("burger king", "blank")).toBeNull();
        expect(pick("mcdonalds", "McRib")).toBeNull();
        expect(pick(null, "")).toBeNull();
    });
});

describe("setItemImage", () => {
    function svc() {
        const row: any = { country: "DEFAULT", conciergeItemImages: {} };
        const s = Object.create(ConciergeService.prototype) as any;
        s.settingsRepo = {
            findOne: async ({ where }: any) => (where.country === "DEFAULT" ? row : null),
            save: async (r: any) => r,
        };
        return { s, row };
    }

    it("saves against the normalised key so every spelling finds it", async () => {
        const { s, row } = svc();
        await s.setItemImage("mcdonalds", "Big Mac®", "https://x/bigmac.jpg");
        expect(row.conciergeItemImages).toEqual({ "mcdonalds/big mac": "https://x/bigmac.jpg" });
        expect(await s.itemImage("mcdonalds", "BIG MAC")).toBe("https://x/bigmac.jpg");
    });

    it("saves a picture any chain may use when given no chain", async () => {
        const { s, row } = svc();
        await s.setItemImage(null, "Coca-Cola 12 Pack", "https://x/coke.jpg");
        expect(Object.keys(row.conciergeItemImages)).toEqual(["*/coca cola 12 pack"]);
    });

    it("clearing removes the entry rather than storing a blank", async () => {
        const { s, row } = svc();
        await s.setItemImage("mcdonalds", "Big Mac", "https://x/bigmac.jpg");
        await s.setItemImage("mcdonalds", "Big Mac", null);
        expect(row.conciergeItemImages).toEqual({});
    });

    it("refuses an item with no name and a chain nobody has heard of", async () => {
        const { s } = svc();
        await expect(s.setItemImage("mcdonalds", "  ", "https://x/a.jpg")).rejects.toThrow(/name/);
        await expect(s.setItemImage("not-a-chain", "Big Mac", "https://x/a.jpg"))
            .rejects.toThrow(/Unknown concierge chain/);
    });

    it("refuses when platform settings have never been written", async () => {
        const s = Object.create(ConciergeService.prototype) as any;
        s.settingsRepo = { findOne: async () => null };
        await expect(s.setItemImage("mcdonalds", "Big Mac", "https://x/a.jpg"))
            .rejects.toThrow(/Platform settings/);
    });

    it("never throws on a read, because a picture is decoration", async () => {
        const s = Object.create(ConciergeService.prototype) as any;
        s.settingsRepo = {
            findOne: async () => {
                throw new Error("database is away");
            },
        };
        expect(await s.itemImageMap()).toEqual({});
        expect(await s.itemImage("mcdonalds", "Big Mac")).toBeNull();
    });
});

/**
 * The library only applies at import time, and by then a shelf may already be
 * full of grey boxes: the 24 Walmart items imported before it existed had no
 * picture between them. This is the catching-up pass.
 */
describe("filling in the items already on a shelf", () => {
    const { CatalogueImportService } = require("../src/services/catalogue-import-service");
    const concierge = require("../src/services/concierge-service").conciergeService;

    function svc(map: Record<string, string>, stores: any[], products: any[]) {
        jest.spyOn(concierge, "itemImageMap").mockResolvedValue(map);
        const s = Object.create(CatalogueImportService.prototype) as any;
        const saved: any[] = [];
        s.merchantProfileRepo = { find: async () => stores };
        s.productRepo = {
            find: async ({ where }: any) =>
                products.filter((p) => p.merchantId === where.merchantId),
            save: async (p: any) => {
                saved.push(p);
                return p;
            },
        };
        return { s, saved };
    }

    const store = (userId: string, chain: string) => ({ userId, conciergeChainSlug: chain });

    afterEach(() => jest.restoreAllMocks());

    it("gives one picture to the same item at every branch", async () => {
        const stores = [store("a", "mcdonalds"), store("b", "mcdonalds")];
        const products = [
            { merchantId: "a", name: "Big Mac", images: [] },
            { merchantId: "b", name: "BIG MAC®", images: [] },
        ];
        const { s } = svc({ "mcdonalds/big mac": "https://x/bigmac.jpg" }, stores, products);
        const out = await s.applyItemImages();
        expect(out).toEqual({ filled: 2, looked: 2, entries: 1 });
        expect(products.every((p) => p.images[0] === "https://x/bigmac.jpg")).toBe(true);
    });

    it("never overwrites a picture an item already has", async () => {
        const products = [{ merchantId: "a", name: "Big Mac", images: ["https://x/real.jpg"] }];
        const { s, saved } = svc(
            { "mcdonalds/big mac": "https://x/generic.jpg" },
            [store("a", "mcdonalds")],
            products,
        );
        const out = await s.applyItemImages();
        expect(out.filled).toBe(0);
        expect(out.looked).toBe(0);
        expect(saved).toHaveLength(0);
        expect(products[0].images).toEqual(["https://x/real.jpg"]);
    });

    it("counts what it looked at even when nothing matched", async () => {
        const products = [{ merchantId: "a", name: "McRib", images: [] }];
        const { s } = svc({ "mcdonalds/big mac": "https://x/b.jpg" }, [store("a", "mcdonalds")], products);
        expect(await s.applyItemImages()).toEqual({ filled: 0, looked: 1, entries: 1 });
    });

    it("does nothing at all, and reads nothing, when the library is empty", async () => {
        const find = jest.fn();
        jest.spyOn(concierge, "itemImageMap").mockResolvedValue({});
        const s = Object.create(CatalogueImportService.prototype) as any;
        s.merchantProfileRepo = { find };
        expect(await s.applyItemImages()).toEqual({ filled: 0, looked: 0, entries: 0 });
        expect(find).not.toHaveBeenCalled();
    });

    it("is safe to press twice", async () => {
        const products = [{ merchantId: "a", name: "Big Mac", images: [] }];
        const { s, saved } = svc(
            { "mcdonalds/big mac": "https://x/bigmac.jpg" },
            [store("a", "mcdonalds")],
            products,
        );
        await s.applyItemImages();
        const second = await s.applyItemImages();
        expect(second.filled).toBe(0);
        expect(saved).toHaveLength(1);
    });
});
