import {
    CatalogueFeedService,
    newSecret,
    secretMatches,
    datasetIdOf,
    RUN_SUCCEEDED,
    feedStaleness,
} from "../src/services/catalogue-feed-service";
import { catalogueImportService, MAX_PRODUCTS_PER_IMPORT } from "../src/services/catalogue-import-service";

/**
 * A standing feed can replace a whole store's shelf, prices included, and it
 * is reachable without a session because Apify calls it. The secret and what
 * happens when a run goes wrong are therefore pinned here.
 */

describe("newSecret", () => {
    it("is long enough to be worth nothing to a guesser", () => {
        expect(newSecret().length).toBeGreaterThanOrEqual(32);
    });

    it("is URL safe, because it rides in a query string", () => {
        for (let i = 0; i < 50; i += 1) {
            expect(newSecret()).toMatch(/^[A-Za-z0-9_-]+$/);
        }
    });

    it("is different every time", () => {
        const seen = new Set(Array.from({ length: 100 }, () => newSecret()));
        expect(seen.size).toBe(100);
    });
});

describe("secretMatches", () => {
    const secret = newSecret();

    it("accepts the right secret", () => {
        expect(secretMatches(secret, secret)).toBe(true);
    });

    it("rejects a wrong one of the same length", () => {
        const wrong = `x${secret.slice(1)}`;
        expect(wrong).toHaveLength(secret.length);
        expect(secretMatches(wrong, secret)).toBe(false);
    });

    it("rejects a prefix rather than throwing on the length mismatch", () => {
        expect(secretMatches(secret.slice(0, 10), secret)).toBe(false);
    });

    it("rejects anything that is not a string", () => {
        for (const v of [undefined, null, 42, {}, [], true]) {
            expect(secretMatches(v, secret)).toBe(false);
        }
    });
});

describe("datasetIdOf", () => {
    it("reads the id off a run payload", () => {
        expect(datasetIdOf({ resource: { defaultDatasetId: "ds1" } })).toBe("ds1");
    });

    it("accepts the flattened form too", () => {
        expect(datasetIdOf({ defaultDatasetId: "ds2" })).toBe("ds2");
    });

    it("gives null when there is none", () => {
        for (const p of [{}, null, undefined, { resource: {} }, { resource: { defaultDatasetId: "  " } }]) {
            expect(datasetIdOf(p)).toBeNull();
        }
    });
});

/** A service wired to fixtures, with the import step stubbed. */
function makeService(feed: any = null) {
    const svc = new CatalogueFeedService();
    const saved: any[] = [];
    (svc as any).feedRepo = {
        find: jest.fn().mockResolvedValue(feed ? [feed] : []),
        findOne: jest.fn().mockResolvedValue(feed),
        create: jest.fn((d: any) => ({ id: "feed-new", ...d })),
        save: jest.fn(async (f: any) => {
            saved.push({ ...f });
            return f;
        }),
        remove: jest.fn(),
    };
    (svc as any).merchantProfileRepo = {
        findOne: jest.fn().mockResolvedValue({ userId: "store-1" }),
    };
    return { svc, saved };
}

const SECRET = newSecret();
const feedFixture = (over: any = {}) => ({
    id: "feed-1",
    merchantId: "store-1",
    label: "Publix Pine Hills",
    secret: SECRET,
    storeZipCode: "32810",
    storeAddress: "5290 W Colonial Dr",
    priceBufferPercent: "7.00",
    currency: "USD",
    isActive: true,
    lastActorId: null,
    lastRunAt: null,
    lastStatus: null,
    lastCreated: 0,
    lastUpdated: 0,
    lastSkipped: 0,
    lastError: null,
    ...over,
});

const succeeded = (datasetId = "ds-1") => ({
    eventType: RUN_SUCCEEDED,
    eventData: { actorId: "actor-9", actorRunId: "run-9" },
    resource: { defaultDatasetId: datasetId, status: "SUCCEEDED" },
});

describe("CatalogueFeedService.create", () => {
    it("issues a secret the caller never chose", async () => {
        const { svc } = makeService();
        const feed = await svc.create({ merchantId: "store-1", label: "Publix", storeZipCode: "32810" });
        expect(feed.secret).toMatch(/^[A-Za-z0-9_-]{32,}$/);
    });

    it("defaults the buffer to the brief's midpoint", async () => {
        const { svc } = makeService();
        const feed = await svc.create({ merchantId: "store-1", label: "Publix", storeZipCode: "32810" });
        expect(Number(feed.priceBufferPercent)).toBe(7);
    });

    it("refuses a feed with no zip, because dispatch matches on it", async () => {
        const { svc } = makeService();
        await expect(
            svc.create({ merchantId: "store-1", label: "Publix", storeZipCode: "  " }),
        ).rejects.toThrow(/storeZipCode is required/);
    });

    it("refuses a buffer outside 0 to 100", async () => {
        const { svc } = makeService();
        await expect(
            svc.create({ merchantId: "store-1", label: "P", storeZipCode: "32810", priceBufferPercent: 140 }),
        ).rejects.toThrow(/between 0 and 100/);
    });

    it("refuses a store that does not exist", async () => {
        const { svc } = makeService();
        (svc as any).merchantProfileRepo.findOne.mockResolvedValue(null);
        await expect(
            svc.create({ merchantId: "nope", label: "P", storeZipCode: "32810" }),
        ).rejects.toThrow(/not found/);
    });
});

describe("CatalogueFeedService.rotateSecret", () => {
    it("replaces the secret, so the old URL stops working", async () => {
        const feed = feedFixture();
        const { svc } = makeService(feed);
        const before = feed.secret;
        const after = await svc.rotateSecret("feed-1");
        expect(after.secret).not.toBe(before);
        expect(secretMatches(before, after.secret)).toBe(false);
    });
});

describe("CatalogueFeedService.handleWebhook", () => {
    beforeEach(() => jest.restoreAllMocks());

    it("refuses a wrong token without saying whether the feed exists", async () => {
        const { svc } = makeService(feedFixture());
        await expect(svc.handleWebhook("feed-1", "wrong", succeeded())).rejects.toThrow("Unknown feed");
    });

    it("refuses an unknown feed with the same words", async () => {
        const { svc } = makeService(null);
        await expect(svc.handleWebhook("nope", SECRET, succeeded())).rejects.toThrow("Unknown feed");
    });

    it("imports the dataset on a successful run", async () => {
        const feed = feedFixture();
        const { svc } = makeService(feed);
        const rows = [{ id: "a", title: "Bananas", price: "$0.69" }];
        jest.spyOn(svc, "fetchDataset").mockResolvedValue(rows);
        const importSpy = jest
            .spyOn(catalogueImportService, "importStore")
            .mockResolvedValue({ storeId: "store-1", created: 1, updated: 0, skipped: [], priceBufferPercent: 7, aggregatorDiscountPercent: 0, restrictedSkipped: 0, imagesIgnored: 0, imagesIgnoredSample: [], imagesFromLibrary: 0, imagesLearned: 0, categoriesAdded: 0, categoryType: "grocery" });

        const out = await svc.handleWebhook("feed-1", SECRET, succeeded());

        expect(out).toEqual({ status: "ok", created: 1, updated: 0, skipped: 0 });
        expect(importSpy).toHaveBeenCalledWith(
            expect.objectContaining({
                merchantId: "store-1",
                storeZipCode: "32810",
                storeAddress: "5290 W Colonial Dr",
                priceBufferPercent: 7,
                currency: "USD",
                rows,
            }),
        );
    });

    it("never runs a dry import: a feed is meant to write", async () => {
        const { svc } = makeService(feedFixture());
        jest.spyOn(svc, "fetchDataset").mockResolvedValue([]);
        const importSpy = jest
            .spyOn(catalogueImportService, "importStore")
            .mockResolvedValue({ storeId: "store-1", created: 0, updated: 0, skipped: [], priceBufferPercent: 7, aggregatorDiscountPercent: 0, restrictedSkipped: 0, imagesIgnored: 0, imagesIgnoredSample: [], imagesFromLibrary: 0, imagesLearned: 0, categoriesAdded: 0, categoryType: "grocery" });
        await svc.handleWebhook("feed-1", SECRET, succeeded());
        expect(importSpy.mock.calls[0][0].dryRun).toBeUndefined();
    });

    it("records what it did on the feed", async () => {
        const feed = feedFixture();
        const { svc, saved } = makeService(feed);
        jest.spyOn(svc, "fetchDataset").mockResolvedValue([]);
        jest.spyOn(catalogueImportService, "importStore").mockResolvedValue({
            storeId: "store-1", created: 12, updated: 3,
            skipped: [{ externalId: "row 4", reason: "no readable price" }],
            priceBufferPercent: 7, aggregatorDiscountPercent: 0, restrictedSkipped: 0, imagesIgnored: 0, imagesIgnoredSample: [], imagesFromLibrary: 0, imagesLearned: 0,
            categoriesAdded: 0, categoryType: "grocery",
        });

        await svc.handleWebhook("feed-1", SECRET, succeeded());

        const last = saved[saved.length - 1];
        expect(last.lastStatus).toBe("ok");
        expect(last.lastCreated).toBe(12);
        expect(last.lastUpdated).toBe(3);
        expect(last.lastSkipped).toBe(1);
        expect(last.lastError).toBeNull();
        expect(last.lastActorId).toBe("actor-9");
        expect(last.lastRunAt).toBeInstanceOf(Date);
    });

    it("ignores an event that is not a finished run", async () => {
        const { svc, saved } = makeService(feedFixture());
        const importSpy = jest.spyOn(catalogueImportService, "importStore");
        const out = await svc.handleWebhook("feed-1", SECRET, { eventType: "ACTOR.RUN.FAILED" });
        expect(out.status).toBe("ignored");
        expect(importSpy).not.toHaveBeenCalled();
        expect(saved[saved.length - 1].lastStatus).toBe("ignored");
    });

    it("ignores a feed that has been switched off", async () => {
        const { svc } = makeService(feedFixture({ isActive: false }));
        const importSpy = jest.spyOn(catalogueImportService, "importStore");
        const out = await svc.handleWebhook("feed-1", SECRET, succeeded());
        expect(out.status).toBe("ignored");
        expect(out.reason).toMatch(/switched off/);
        expect(importSpy).not.toHaveBeenCalled();
    });

    it("records a run that carried no dataset as a failure", async () => {
        const { svc, saved } = makeService(feedFixture());
        const out = await svc.handleWebhook("feed-1", SECRET, { eventType: RUN_SUCCEEDED, resource: {} });
        expect(out.status).toBe("failed");
        expect(saved[saved.length - 1].lastError).toMatch(/no dataset id/);
    });

    it("records an Apify failure instead of throwing at the webhook", async () => {
        const { svc, saved } = makeService(feedFixture());
        jest.spyOn(svc, "fetchDataset").mockRejectedValue(new Error("Apify returned 401 for dataset ds-1"));
        const out = await svc.handleWebhook("feed-1", SECRET, succeeded());
        expect(out.status).toBe("failed");
        expect(out.reason).toMatch(/401/);
        expect(saved[saved.length - 1].lastStatus).toBe("failed");
    });

    it("records an import failure the same way, rather than retrying forever", async () => {
        const { svc, saved } = makeService(feedFixture());
        jest.spyOn(svc, "fetchDataset").mockResolvedValue([{ junk: true }]);
        jest.spyOn(catalogueImportService, "importStore").mockRejectedValue(
            new Error("No products could be read from that file"),
        );
        const out = await svc.handleWebhook("feed-1", SECRET, succeeded());
        expect(out.status).toBe("failed");
        expect(saved[saved.length - 1].lastError).toMatch(/No products/);
    });
});

describe("CatalogueFeedService.fetchDataset", () => {
    const realFetch = global.fetch;
    afterEach(() => {
        global.fetch = realFetch;
        delete process.env.APIFY_TOKEN;
    });

    it("asks Apify for the clean rows, capped at the import limit", async () => {
        const { svc } = makeService();
        const spy = jest.fn().mockResolvedValue({ ok: true, json: async () => [{ a: 1 }] });
        global.fetch = spy as any;

        const rows = await svc.fetchDataset("ds-1");

        expect(rows).toEqual([{ a: 1 }]);
        const url = spy.mock.calls[0][0] as string;
        expect(url).toContain("/datasets/ds-1/items");
        expect(url).toContain("clean=true");
        expect(url).toContain(`limit=${MAX_PRODUCTS_PER_IMPORT}`);
    });

    it("sends the token when there is one, and no header when there is not", async () => {
        const { svc } = makeService();
        const spy = jest.fn().mockResolvedValue({ ok: true, json: async () => [] });
        global.fetch = spy as any;

        await svc.fetchDataset("ds-1");
        expect(spy.mock.calls[0][1].headers).toEqual({});

        process.env.APIFY_TOKEN = "tok-123";
        await svc.fetchDataset("ds-1");
        expect(spy.mock.calls[1][1].headers).toEqual({ Authorization: "Bearer tok-123" });
    });

    it("escapes the dataset id rather than pasting it into the URL", async () => {
        const { svc } = makeService();
        const spy = jest.fn().mockResolvedValue({ ok: true, json: async () => [] });
        global.fetch = spy as any;
        await svc.fetchDataset("../../users/me");
        expect(spy.mock.calls[0][0]).toContain("/datasets/..%2F..%2Fusers%2Fme/items");
    });

    it("throws with the status when Apify refuses", async () => {
        const { svc } = makeService();
        global.fetch = jest.fn().mockResolvedValue({ ok: false, status: 404 }) as any;
        await expect(svc.fetchDataset("ds-1")).rejects.toThrow(/404/);
    });

    it("throws when the dataset is not a list", async () => {
        const { svc } = makeService();
        global.fetch = jest.fn().mockResolvedValue({ ok: true, json: async () => ({ error: "x" }) }) as any;
        await expect(svc.fetchDataset("ds-1")).rejects.toThrow(/not a list/);
    });
});

/**
 * When a shelf stops being worth trusting.
 *
 * A grocery price moves weekly and a menu monthly, so the cadence differs by
 * tier. Getting this wrong is quiet: nothing breaks, the prices are simply
 * last month's, and the difference comes out of our margin at the till.
 */
describe("feedStaleness", () => {
    const made = new Date("2026-12-01T00:00:00Z");
    const day = 24 * 60 * 60_000;

    it("counts from the last run", () => {
        const s = feedStaleness(
            { createdAt: made, lastRunAt: new Date("2026-12-10T00:00:00Z"), refreshEveryDays: 7 } as any,
            new Date("2026-12-15T00:00:00Z"),
        );
        expect(s.isStale).toBe(false);
        expect(s.dueAt.toISOString()).toBe("2026-12-17T00:00:00.000Z");
    });

    it("treats a feed that has never run as due from the day it was made", () => {
        // An empty shelf is not a fresh one.
        const s = feedStaleness(
            { createdAt: made, lastRunAt: null, refreshEveryDays: 7 } as any,
            new Date(made.getTime() + 9 * day),
        );
        expect(s.isStale).toBe(true);
        expect(s.overdueDays).toBe(2);
    });

    it("gives a menu a month and a grocery shelf a week", () => {
        const at = new Date(made.getTime() + 10 * day);
        const menu = feedStaleness({ createdAt: made, lastRunAt: made, refreshEveryDays: 30 } as any, at);
        const shelf = feedStaleness({ createdAt: made, lastRunAt: made, refreshEveryDays: 7 } as any, at);
        expect(menu.isStale).toBe(false);
        expect(shelf.isStale).toBe(true);
    });

    it("reports nothing overdue before the due date", () => {
        const s = feedStaleness(
            { createdAt: made, lastRunAt: made, refreshEveryDays: 7 } as any,
            new Date(made.getTime() + day),
        );
        expect(s.overdueDays).toBe(0);
    });

    it("falls back to a week when the cadence is missing or nonsense", () => {
        const at = new Date(made.getTime() + 8 * day);
        for (const bad of [0, -3, null, undefined]) {
            const s = feedStaleness({ createdAt: made, lastRunAt: made, refreshEveryDays: bad } as any, at);
            expect(s.isStale).toBe(true);
        }
    });
});
