import { conciergeService } from "../src/services/concierge-service";
import { catalogueImportService } from "../src/services/catalogue-import-service";

/**
 * The picture library, and the two passes that make it worth having.
 *
 * Setting a picture by hand was always possible; the trouble was that the
 * library starts empty, so the fill-in pass had nothing to give out and
 * nobody was going to type several hundred URLs to find out whether it
 * worked. The harvest pass reads back the photos an import already brought,
 * which turns one good import into every branch's pictures.
 */

const svc = conciergeService as any;
const importer = catalogueImportService as any;

/** The one global settings row. Chain marks and item pictures live only on DEFAULT. */
const settingsRepo = (row: any) => ({
    find: jest.fn().mockResolvedValue(row ? [row] : []),
    findOne: jest.fn(async ({ where }: any) =>
        row && (row.country ?? "DEFAULT") === where.country ? row : null,
    ),
    save: jest.fn(async (r: any) => r),
});

afterEach(() => jest.restoreAllMocks());

describe("addItemImages", () => {
    it("writes the whole batch in one save", async () => {
        const row: any = { conciergeItemImages: {} };
        const repo = settingsRepo(row);
        svc.settingsRepo = repo;

        const out = await conciergeService.addItemImages({
            "walmart/bananas": "https://x/b.jpg",
            "walmart/milk": "https://x/m.jpg",
        });

        expect(out).toEqual({ added: 2, entries: 2 });
        expect(repo.save).toHaveBeenCalledTimes(1);
    });

    it("never overwrites a picture that is already there", async () => {
        const row: any = { conciergeItemImages: { "walmart/bananas": "https://chosen/by-hand.jpg" } };
        svc.settingsRepo = settingsRepo(row);

        const out = await conciergeService.addItemImages({
            "walmart/bananas": "https://scraped/off-a-shelf.jpg",
        });

        expect(out.added).toBe(0);
        expect(row.conciergeItemImages["walmart/bananas"]).toBe("https://chosen/by-hand.jpg");
    });

    it("drops anything that is not an http address", async () => {
        const row: any = { conciergeItemImages: {} };
        svc.settingsRepo = settingsRepo(row);

        const out = await conciergeService.addItemImages({
            "walmart/a": "data:image/png;base64,AAAA",
            "walmart/b": "   ",
            "walmart/c": "https://x/c.jpg",
        });

        expect(out.added).toBe(1);
        expect(Object.keys(row.conciergeItemImages)).toEqual(["walmart/c"]);
    });

    it("saves nothing at all when every key is already answered", async () => {
        const row: any = { conciergeItemImages: { "walmart/bananas": "https://x/b.jpg" } };
        const repo = settingsRepo(row);
        svc.settingsRepo = repo;

        await conciergeService.addItemImages({ "walmart/bananas": "https://y/b.jpg" });

        expect(repo.save).not.toHaveBeenCalled();
    });
});

describe("harvestItemImages", () => {
    const wire = (stores: any[], productsByMerchant: Record<string, any[]>) => {
        importer.merchantProfileRepo = { find: jest.fn().mockResolvedValue(stores) };
        importer.productRepo = {
            find: jest.fn(async ({ where }: any) => productsByMerchant[where.merchantId] ?? []),
            save: jest.fn(async (p: any) => p),
        };
    };

    it("files a branch's photo under the chain, so every other branch gets it", async () => {
        const row: any = { conciergeItemImages: {} };
        svc.settingsRepo = settingsRepo(row);
        wire(
            [
                { userId: "m1", conciergeChainSlug: "walmart" },
                { userId: "m2", conciergeChainSlug: "walmart" },
            ],
            {
                m1: [{ name: "Fresh Bananas, Each", images: ["https://x/bananas.jpg"] }],
                m2: [{ name: "Fresh Bananas, Each", images: [] }],
            },
        );

        const out = await catalogueImportService.harvestItemImages();

        expect(out).toEqual({ learned: 1, scanned: 1, entries: 1 });
        expect(row.conciergeItemImages["walmart/fresh bananas each"]).toBe("https://x/bananas.jpg");
    });

    it("files under every chain when asked to", async () => {
        const row: any = { conciergeItemImages: {} };
        svc.settingsRepo = settingsRepo(row);
        wire(
            [{ userId: "m1", conciergeChainSlug: "walmart" }],
            { m1: [{ name: "Bananas", images: ["https://x/b.jpg"] }] },
        );

        await catalogueImportService.harvestItemImages({ everyChain: true });

        expect(row.conciergeItemImages["*/bananas"]).toBe("https://x/b.jpg");
    });

    it("skips a concierge store with no chain behind it", async () => {
        // The live database has one: a test merchant marked concierge whose
        // shelf holds "Barber", "Graphic Design" and "Test". Harvesting it
        // would hand those photos to every real shop selling that word.
        const row: any = { conciergeItemImages: {} };
        svc.settingsRepo = settingsRepo(row);
        wire(
            [{ userId: "m1", conciergeChainSlug: null }],
            { m1: [{ name: "Barber", images: ["https://x/barber.jpg"] }] },
        );

        const out = await catalogueImportService.harvestItemImages();

        expect(out).toEqual({ learned: 0, scanned: 0, entries: 0 });
    });

    it("ignores an image field holding a web page rather than a picture", async () => {
        const row: any = { conciergeItemImages: {} };
        svc.settingsRepo = settingsRepo(row);
        wire(
            [{ userId: "m1", conciergeChainSlug: "walmart" }],
            {
                m1: [
                    { name: "Advil", images: ["not-a-url"] },
                    { name: "Tylenol", images: [] },
                    { name: "Milk", images: null },
                ],
            },
        );

        const out = await catalogueImportService.harvestItemImages();
        expect(out.learned).toBe(0);
    });

    it("gives the same answer whichever order the stores come back in", async () => {
        const run = async (stores: any[]) => {
            const row: any = { conciergeItemImages: {} };
            svc.settingsRepo = settingsRepo(row);
            wire(stores, {
                m1: [{ name: "Milk", images: ["https://x/first.jpg"] }],
                m2: [{ name: "Milk", images: ["https://x/second.jpg"] }],
            });
            await catalogueImportService.harvestItemImages();
            return row.conciergeItemImages["walmart/milk"];
        };

        const a = await run([
            { userId: "m1", conciergeChainSlug: "walmart" },
            { userId: "m2", conciergeChainSlug: "walmart" },
        ]);
        expect(a).toBe("https://x/first.jpg");
    });

    it("adds nothing the second time it is run", async () => {
        const row: any = { conciergeItemImages: {} };
        svc.settingsRepo = settingsRepo(row);
        wire(
            [{ userId: "m1", conciergeChainSlug: "walmart" }],
            { m1: [{ name: "Bananas", images: ["https://x/b.jpg"] }] },
        );

        const first = await catalogueImportService.harvestItemImages();
        const second = await catalogueImportService.harvestItemImages();

        expect(first.learned).toBe(1);
        expect(second.learned).toBe(0);
        expect(second.scanned).toBe(1);
    });
});
