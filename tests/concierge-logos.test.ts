import { ConciergeService, conciergeService, gatherLogos } from "../src/services/concierge-service";

/**
 * A scraped catalogue usually arrives with no usable images: the JSON that
 * started this had "https://unsplash.com" in every image field, which is a
 * web page and not a picture. A shelf of grey boxes tells a shopper nothing
 * about whose shelf it is, so the chain's mark stands in.
 *
 * It is set once per chain and carried to that chain's storefronts, because
 * a storefront exists per zip and a Walmart in Apopka and a Walmart in
 * Burbank are different shops with the same sign.
 */

const svc = conciergeService as any;

// One row, and it is the global one: platform_settings holds a row per
// country and the chain marks live only on DEFAULT.
const settingsRepo = (row: any) => {
    if (row && !row.country) row.country = "DEFAULT";
    return {
        find: jest.fn().mockResolvedValue(row ? [row] : []),
        findOne: jest.fn(async ({ where }: any) =>
            row && row.country === where.country ? row : null,
        ),
        save: jest.fn(async (r: any) => r),
    };
};

afterEach(() => jest.restoreAllMocks());

describe("chainLogo", () => {
    it("reads a chain's mark out of platform settings", async () => {
        svc.settingsRepo = settingsRepo({ conciergeChainLogos: { walmart: "https://x/w.png" } });
        expect(await conciergeService.chainLogo("walmart")).toBe("https://x/w.png");
    });

    it("gives null for a chain with no mark, and for no chain at all", async () => {
        svc.settingsRepo = settingsRepo({ conciergeChainLogos: { walmart: "https://x/w.png" } });
        expect(await conciergeService.chainLogo("kroger")).toBeNull();
        expect(await conciergeService.chainLogo(null)).toBeNull();
        expect(await conciergeService.chainLogo("")).toBeNull();
    });

    it("gives null rather than throwing when settings have never been written", async () => {
        svc.settingsRepo = settingsRepo(null);
        expect(await conciergeService.chainLogo("walmart")).toBeNull();
    });

    it("ignores a blank string left in the map", async () => {
        svc.settingsRepo = settingsRepo({ conciergeChainLogos: { walmart: "   " } });
        expect(await conciergeService.chainLogo("walmart")).toBeNull();
    });
});

describe("setChainLogo", () => {
    it("refuses a chain that is not on the list", async () => {
        svc.settingsRepo = settingsRepo({ conciergeChainLogos: {} });
        await expect(conciergeService.setChainLogo("not-a-chain", "https://x/a.png"))
            .rejects.toThrow(/Unknown concierge chain/);
    });

    it("saves the mark and carries it to that chain's storefronts", async () => {
        const row: any = { conciergeChainLogos: {} };
        svc.settingsRepo = settingsRepo(row);
        const stores = [
            { userId: "a", conciergeChainSlug: "walmart", logoUrl: null },
            { userId: "b", conciergeChainSlug: "walmart", logoUrl: null },
        ];
        svc.merchantProfileRepo = {
            find: jest.fn().mockResolvedValue(stores),
            save: jest.fn(async (s: any) => s),
        };

        const out = await conciergeService.setChainLogo("walmart", "https://x/w.png");
        expect(out).toEqual({ chainSlug: "walmart", logoUrl: "https://x/w.png", storesUpdated: 2 });
        expect(row.conciergeChainLogos.walmart).toBe("https://x/w.png");
        expect(stores.every((s) => s.logoUrl === "https://x/w.png")).toBe(true);
    });

    it("leaves a storefront that was given its own sign by hand", async () => {
        const row: any = { conciergeChainLogos: { walmart: "https://x/old.png" } };
        svc.settingsRepo = settingsRepo(row);
        const stores = [
            { userId: "a", conciergeChainSlug: "walmart", logoUrl: "https://x/old.png" },
            { userId: "b", conciergeChainSlug: "walmart", logoUrl: "https://x/mine.png" },
        ];
        svc.merchantProfileRepo = {
            find: jest.fn().mockResolvedValue(stores),
            save: jest.fn(async (s: any) => s),
        };

        const out = await conciergeService.setChainLogo("walmart", "https://x/new.png");
        expect(out.storesUpdated).toBe(1);
        expect(stores[0].logoUrl).toBe("https://x/new.png");
        expect(stores[1].logoUrl).toBe("https://x/mine.png");
    });

    it("clearing a mark takes it off the shops that were using it", async () => {
        const row: any = { conciergeChainLogos: { walmart: "https://x/w.png" } };
        svc.settingsRepo = settingsRepo(row);
        const stores = [{ userId: "a", conciergeChainSlug: "walmart", logoUrl: "https://x/w.png" }];
        svc.merchantProfileRepo = {
            find: jest.fn().mockResolvedValue(stores),
            save: jest.fn(async (s: any) => s),
        };

        const out = await conciergeService.setChainLogo("walmart", null);
        expect(out.logoUrl).toBeNull();
        expect(row.conciergeChainLogos.walmart).toBeUndefined();
        expect(stores[0].logoUrl).toBeNull();
    });

    it("refuses when platform settings have never been written", async () => {
        svc.settingsRepo = settingsRepo(null);
        await expect(conciergeService.setChainLogo("walmart", "https://x/w.png"))
            .rejects.toThrow(/Platform settings/);
    });
});

describe("setStoreLogo", () => {
    it("saves one storefront's own sign", async () => {
        const store: any = { userId: "a", conciergeChainSlug: "walmart", logoUrl: null };
        svc.merchantProfileRepo = {
            findOne: jest.fn().mockResolvedValue(store),
            save: jest.fn(async (s: any) => s),
        };
        const out = await conciergeService.setStoreLogo("a", "https://x/mine.png");
        expect(out.logoUrl).toBe("https://x/mine.png");
    });

    it("clearing it falls back to the chain's, not to nothing", async () => {
        const store: any = { userId: "a", conciergeChainSlug: "walmart", logoUrl: "https://x/mine.png" };
        svc.settingsRepo = settingsRepo({ conciergeChainLogos: { walmart: "https://x/w.png" } });
        svc.merchantProfileRepo = {
            findOne: jest.fn().mockResolvedValue(store),
            save: jest.fn(async (s: any) => s),
        };
        const out = await conciergeService.setStoreLogo("a", null);
        expect(out.logoUrl).toBe("https://x/w.png");
    });

    it("refuses a store that does not exist", async () => {
        svc.merchantProfileRepo = { findOne: jest.fn().mockResolvedValue(null) };
        await expect(conciergeService.setStoreLogo("nope", "https://x/a.png"))
            .rejects.toThrow(/Store not found/);
    });
});

describe("storesNearZip", () => {
    const qb = (rows: any[]) => {
        const b: any = {};
        b.where = () => b;
        b.andWhere = jest.fn(() => b);
        b.orderBy = () => b;
        b.getMany = async () => rows;
        return b;
    };

    it("gives back nothing at all for a zip that is not a zip", async () => {
        svc.merchantProfileRepo = { createQueryBuilder: () => qb([]) };
        expect(await conciergeService.storesNearZip("nope")).toEqual([]);
    });

    it("carries each shop's mark and its lead time", async () => {
        svc.merchantProfileRepo = {
            createQueryBuilder: () => qb([
                {
                    userId: "a",
                    businessName: "Walmart - 32702 (Apopka FL)",
                    logoUrl: "https://x/w.png",
                    conciergeTier: "grocery_retail",
                    storeZipCode: "32702",
                    conciergePrepMinutes: null,
                },
            ]),
        };
        const out = await conciergeService.storesNearZip("32702");
        expect(out).toEqual([{
            id: "a",
            name: "Walmart - 32702 (Apopka FL)",
            logoUrl: "https://x/w.png",
            tier: "grocery_retail",
            zip: "32702",
            // The grocery tier's own lead time, since this branch has none.
            leadMinutes: 90,
        }]);
    });

    it("prefers a lead time somebody set for that branch", async () => {
        svc.merchantProfileRepo = {
            createQueryBuilder: () => qb([{
                userId: "a", businessName: "S", logoUrl: null,
                conciergeTier: "fast_food", storeZipCode: "32702", conciergePrepMinutes: 25,
            }]),
        };
        expect((await conciergeService.storesNearZip("32702"))[0].leadMinutes).toBe(25);
    });

    it("leaves out a branch paused into the future", async () => {
        const future = new Date(Date.now() + 86_400_000);
        const past = new Date(Date.now() - 86_400_000);
        svc.merchantProfileRepo = {
            createQueryBuilder: () => qb([
                { userId: "a", businessName: "Closed", conciergeTier: "grocery_retail", storeZipCode: "32702", conciergePausedUntil: future },
                { userId: "b", businessName: "Open", conciergeTier: "grocery_retail", storeZipCode: "32702", conciergePausedUntil: past },
            ]),
        };
        expect((await conciergeService.storesNearZip("32702")).map((s) => s.name)).toEqual(["Open"]);
    });

    it("narrows to one shelf when a screen asks for one", async () => {
        const b = qb([]);
        svc.merchantProfileRepo = { createQueryBuilder: () => b };
        await conciergeService.storesNearZip("32702", "fast_food" as any);
        const calls = b.andWhere.mock.calls.map((c: any[]) => c[0]).join(" ");
        expect(calls).toContain("conciergeTier");
    });
});

/**
 * platform_settings holds one row per country. The first version of the
 * chain-logo code read and wrote "whichever row comes back first", so every
 * save landed on a different country and every read showed a different
 * answer. After about a dozen logos the admin page looked wiped: the marks
 * were never lost, only scattered across KE, ZA and TZ.
 */
describe("chain marks belong on one settings row", () => {
    const row = (country: string, logos: Record<string, string>, minutes: number) => ({
        id: country,
        country,
        conciergeChainLogos: logos,
        updatedAt: new Date(2026, 11, 20, 14, minutes),
    });

    function svcWith(rows: any[]) {
        const svc = Object.create(ConciergeService.prototype) as any;
        const saved: any[] = [];
        svc.settingsRepo = {
            find: async () => rows,
            findOne: async ({ where }: any) => rows.find((r) => r.country === where.country) || null,
            save: async (v: any) => {
                saved.push(v);
                return v;
            },
        };
        svc.merchantProfileRepo = { find: async () => [], save: async (v: any) => v };
        return { svc, saved };
    }

    it("reads the global row, not whichever one the database returns first", async () => {
        const { svc } = svcWith([
            row("KE", { walmart: "https://ke/walmart.png" }, 52),
            row("DEFAULT", { walmart: "https://default/walmart.png" }, 57),
        ]);
        expect(await svc.chainLogoMap()).toEqual({ walmart: "https://default/walmart.png" });
    });

    it("writes to the global row even when another row is returned first", async () => {
        const { svc, saved } = svcWith([
            row("KE", {}, 52),
            row("DEFAULT", {}, 57),
        ]);
        await svc.setChainLogo("walmart", "https://example.com/walmart.png");
        const target = saved.flat().find((r: any) => r.country === "DEFAULT");
        expect(target.conciergeChainLogos).toEqual({ walmart: "https://example.com/walmart.png" });
    });

    it("still shows marks stranded on other rows rather than an empty page", async () => {
        const { svc } = svcWith([
            row("KE", { walmart: "https://ke/walmart.png", target: "https://ke/target.png" }, 52),
            row("ZA", { walmart: "https://za/walmart.png" }, 57),
            row("DEFAULT", {}, 1),
        ]);
        expect(await svc.chainLogoMap()).toEqual({
            // The later row wins the chain both of them name.
            walmart: "https://za/walmart.png",
            target: "https://ke/target.png",
        });
    });

    it("gathers the stranded marks onto the global row on the next save", async () => {
        const rows = [
            row("KE", { target: "https://ke/target.png" }, 52),
            row("ZA", { costco: "https://za/costco.png" }, 57),
            row("DEFAULT", {}, 1),
        ];
        const { svc } = svcWith(rows);
        await svc.setChainLogo("walmart", "https://example.com/walmart.png");
        const global = rows.find((r) => r.country === "DEFAULT")!;
        expect(global.conciergeChainLogos).toEqual({
            target: "https://ke/target.png",
            costco: "https://za/costco.png",
            walmart: "https://example.com/walmart.png",
        });
        // And the rows they should never have been on are left empty, so the
        // gather costs nothing the second time.
        expect(rows.find((r) => r.country === "KE")!.conciergeChainLogos).toEqual({});
        expect(rows.find((r) => r.country === "ZA")!.conciergeChainLogos).toEqual({});
    });

    it("never lets a stray overwrite what the global row already says", async () => {
        const rows = [
            row("KE", { walmart: "https://ke/walmart.png" }, 59),
            row("DEFAULT", { walmart: "https://default/walmart.png" }, 1),
        ];
        const { svc } = svcWith(rows);
        await svc.setChainLogo("target", "https://example.com/target.png");
        expect(rows.find((r) => r.country === "DEFAULT")!.conciergeChainLogos.walmart).toBe(
            "https://default/walmart.png",
        );
    });
});

describe("gatherLogos", () => {
    it("takes the most recently touched row's answer", () => {
        expect(
            gatherLogos([
                { conciergeChainLogos: { a: "new" }, updatedAt: new Date(2) },
                { conciergeChainLogos: { a: "old", b: "b" }, updatedAt: new Date(1) },
            ]),
        ).toEqual({ a: "new", b: "b" });
    });

    it("skips blanks and rows with nothing on them", () => {
        expect(
            gatherLogos([
                { conciergeChainLogos: { a: "  " }, updatedAt: new Date(1) },
                { conciergeChainLogos: null, updatedAt: new Date(2) },
                {},
            ]),
        ).toEqual({});
    });

    it("trims what it keeps", () => {
        expect(gatherLogos([{ conciergeChainLogos: { a: " x " } }])).toEqual({ a: "x" });
    });
});
