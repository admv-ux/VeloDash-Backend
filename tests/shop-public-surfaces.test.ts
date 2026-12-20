import { ShopController } from "../src/controllers/ShopController";
import { merchantAccessService } from "../src/services/merchant-access-service";
import { conciergeService } from "../src/services/concierge-service";
import { LAUNCH_AREAS, CONCIERGE_CHAINS } from "../src/config/concierge-chains";

/**
 * The two public endpoints the website reads.
 *
 * Both are open to anyone, so the thing that matters is what they do NOT say:
 * nothing about where a catalogue comes from, what a club membership costs us
 * or how an order is placed. And neither may promise coverage we cannot keep.
 */

const res = () => {
    const out: any = { body: null, code: 200 };
    out.json = jest.fn((b: any) => { out.body = b; return out; });
    out.status = jest.fn((c: number) => { out.code = c; return out; });
    return out;
};

const controller = new ShopController();

beforeEach(() => jest.restoreAllMocks());

describe("GET /shop/sell-access", () => {
    it("says selling is open where it is", async () => {
        jest.spyOn(merchantAccessService, "canSellFrom").mockResolvedValue(true);
        const r = res();
        await controller.sellAccess({ query: { country: "gh" } } as any, r);
        expect(r.body).toEqual({ country: "GH", sellingEnabled: true });
    });

    it("says it is closed where we stock the shelf ourselves", async () => {
        jest.spyOn(merchantAccessService, "canSellFrom").mockResolvedValue(false);
        const r = res();
        await controller.sellAccess({ query: { country: "US" } } as any, r);
        expect(r.body.sellingEnabled).toBe(false);
    });

    it("reads a missing country as closed, which shows the application", async () => {
        const spy = jest.spyOn(merchantAccessService, "canSellFrom");
        const r = res();
        await controller.sellAccess({ query: {} } as any, r);
        expect(r.body).toEqual({ country: null, sellingEnabled: false });
        expect(spy).not.toHaveBeenCalled();
    });

    it("answers rather than erroring when the lookup fails", async () => {
        // It sits on a page somebody is trying to apply from. A 500 there
        // would hide the form.
        jest.spyOn(merchantAccessService, "canSellFrom").mockRejectedValue(new Error("db down"));
        const r = res();
        await controller.sellAccess({ query: { country: "US" } } as any, r);
        expect(r.body).toEqual({ country: "US", sellingEnabled: false });
    });
});

describe("GET /shop/same-day", () => {
    it("lists the areas when no zip is given", async () => {
        const r = res();
        await controller.sameDay({ query: {} } as any, r);
        expect(r.body.areas).toHaveLength(LAUNCH_AREAS.length);
        expect(r.body.covered).toBe(false);
        expect(r.body.zip).toBeNull();
    });

    it("covers a launch zip that has a shop set up", async () => {
        jest.spyOn(conciergeService, "publicStoresInZip").mockResolvedValue([
            { name: "Walmart 90015", tier: "grocery_retail", logoUrl: "https://x/w.png" },
        ]);
        const r = res();
        await controller.sameDay({ query: { zip: "90015" } } as any, r);
        expect(r.body.covered).toBe(true);
        expect(r.body.area).toEqual({ city: "Los Angeles", state: "CA" });
        expect(r.body.stores).toHaveLength(1);
    });

    it("does not call a launch zip covered when no shop is set up there yet", async () => {
        // A driver working the area is half of it. Without a shelf we can
        // collect from, two hours is a promise with nothing behind it.
        jest.spyOn(conciergeService, "publicStoresInZip").mockResolvedValue([]);
        const r = res();
        await controller.sameDay({ query: { zip: "90015" } } as any, r);
        expect(r.body.covered).toBe(false);
        expect(r.body.area).toEqual({ city: "Los Angeles", state: "CA" });
    });

    it("does not look up shops outside a launch area at all", async () => {
        const spy = jest.spyOn(conciergeService, "publicStoresInZip");
        const r = res();
        await controller.sameDay({ query: { zip: "10001" } } as any, r);
        expect(r.body.covered).toBe(false);
        expect(r.body.area).toBeNull();
        expect(spy).not.toHaveBeenCalled();
    });

    it("treats a zip+4 as its five digits and junk as no zip", async () => {
        jest.spyOn(conciergeService, "publicStoresInZip").mockResolvedValue([]);
        const r = res();
        await controller.sameDay({ query: { zip: "90015-1234" } } as any, r);
        expect(r.body.zip).toBe("90015");

        const r2 = res();
        await controller.sameDay({ query: { zip: "abc" } } as any, r2);
        expect(r2.body.zip).toBeNull();
    });

    it("names the brands by shelf, with a mark and nothing else", async () => {
        const r = res();
        await controller.sameDay({ query: {} } as any, r);
        const all = [...r.body.chains.grocery, ...r.body.chains.fastFood, ...r.body.chains.pharmacy];
        expect(all).toHaveLength(CONCIERGE_CHAINS.length);
        // A name and a logo, and strictly those two keys: no source, no
        // membership flag, no slug riding along in a field nobody looked at.
        for (const entry of all) {
            expect(Object.keys(entry).sort()).toEqual(["logoUrl", "name"]);
            expect(typeof entry.name).toBe("string");
        }
        expect(JSON.stringify(r.body)).not.toMatch(/apify|aggregator|membership|static/i);
    });

    it("says nothing about where a chain's catalogue comes from", async () => {
        // The chain config carries pickupSupport, source and a slug. None
        // of them is the shopper's business, and a spread would have taken
        // all three along without anyone noticing.
        const r = res();
        await controller.sameDay({ query: {} } as any, r);
        expect(JSON.stringify(r.body)).not.toMatch(/pickupSupport|leadMinutes|slug/i);
    });
});

/**
 * Which storefronts the public page is allowed to name.
 *
 * Production has a merchant that was flagged `concierge_pickup` by hand and
 * never given a chain, a tier or a lead time. It is not a shop anybody can
 * be sent to, so it must not count towards covering a zip.
 */
describe("conciergeService.publicStoresInZip", () => {
    const future = new Date(Date.now() + 86_400_000);
    const past = new Date(Date.now() - 86_400_000);

    const run = async (rows: any[]) => {
        const repo = { find: jest.fn().mockResolvedValue(rows) };
        (conciergeService as any).merchantProfileRepo = repo;
        return conciergeService.publicStoresInZip("90015");
    };

    it("names a provisioned storefront", async () => {
        const out = await run([
            { businessName: "Walmart - 90015", conciergeChainSlug: "walmart", conciergeTier: "grocery_retail" },
        ]);
        expect(out).toEqual([{ name: "Walmart - 90015", tier: "grocery_retail", logoUrl: null }]);
    });

    it("skips a row flagged concierge with no chain behind it", async () => {
        const out = await run([
            { businessName: "Logistics Inc", conciergeChainSlug: null, conciergeTier: null },
        ]);
        expect(out).toEqual([]);
    });

    it("skips a branch paused into the future, and keeps one whose pause has run out", async () => {
        const out = await run([
            {
                businessName: "Closed one",
                conciergeChainSlug: "kroger",
                conciergeTier: "grocery_retail",
                conciergePausedUntil: future,
            },
            {
                businessName: "Open again",
                conciergeChainSlug: "kroger",
                conciergeTier: "grocery_retail",
                conciergePausedUntil: past,
            },
        ]);
        expect(out.map((s) => s.name)).toEqual(["Open again"]);
    });

    it("refuses a zip that is not five digits without touching the database", async () => {
        const repo = { find: jest.fn() };
        (conciergeService as any).merchantProfileRepo = repo;
        expect(await conciergeService.publicStoresInZip("abc")).toEqual([]);
        expect(repo.find).not.toHaveBeenCalled();
    });
});
