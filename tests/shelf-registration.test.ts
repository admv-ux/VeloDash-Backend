import { catalogueImportService } from "../src/services/catalogue-import-service";

/**
 * A shelf nobody has registered is a shelf the grocery, food and pharmacy
 * screens cannot ask for: those screens list by category TYPE, and the type
 * lives on the category row. Live had Dairy & Eggs, Fresh Produce and ten
 * more sitting on products with no category row anywhere, so the grocery
 * screen resolved to nothing and showed two empty headings.
 */

const svc = catalogueImportService as any;

const categoryRepo = (existing: any[] = []) => {
    const rows = [...existing];
    return {
        rows,
        findOne: jest.fn(async ({ where }: any) => {
            const clauses = Array.isArray(where) ? where : [where];
            return rows.find((r) =>
                clauses.some((c: any) =>
                    (c.slug !== undefined && r.slug === c.slug) ||
                    (c.name !== undefined && r.name === c.name),
                ),
            ) || null;
        }),
        create: (r: any) => r,
        save: jest.fn(async (r: any) => { rows.push(r); return r; }),
    };
};

describe("ensureCategories", () => {
    it("adds one row per shelf, with the slug and the type", async () => {
        const repo = categoryRepo();
        svc.categoryRepo = repo;
        const added = await svc.ensureCategories(["Dairy & Eggs", "Fresh Produce"], "grocery");
        expect(added).toBe(2);
        expect(repo.rows).toEqual([
            { name: "Dairy & Eggs", slug: "dairy-and-eggs", type: "grocery", isActive: true },
            { name: "Fresh Produce", slug: "fresh-produce", type: "grocery", isActive: true },
        ]);
    });

    it("writes each shelf once however often it appears", async () => {
        const repo = categoryRepo();
        svc.categoryRepo = repo;
        expect(await svc.ensureCategories(["Snacks", "Snacks", " Snacks "], "grocery")).toBe(1);
    });

    it("skips blanks and names with no letters in them", async () => {
        const repo = categoryRepo();
        svc.categoryRepo = repo;
        expect(await svc.ensureCategories(["", "  ", "---"], "grocery")).toBe(0);
        expect(repo.rows).toHaveLength(0);
    });

    it("leaves an existing row alone", async () => {
        const repo = categoryRepo([{ name: "Snacks", slug: "snacks", type: "grocery" }]);
        svc.categoryRepo = repo;
        expect(await svc.ensureCategories(["Snacks"], "grocery")).toBe(0);
    });

    it("moves a row off the catch-all onto the screen it belongs to", async () => {
        const repo = categoryRepo([{ name: "Snacks", slug: "snacks", type: "marketplace" }]);
        svc.categoryRepo = repo;
        await svc.ensureCategories(["Snacks"], "grocery");
        expect(repo.rows[0].type).toBe("grocery");
    });

    it("never moves a row a human already filed somewhere real", async () => {
        const repo = categoryRepo([{ name: "Snacks", slug: "snacks", type: "food" }]);
        svc.categoryRepo = repo;
        await svc.ensureCategories(["Snacks"], "grocery");
        expect(repo.rows[0].type).toBe("food");
    });

    it("keeps going when one row clashes on its unique name", async () => {
        // A category row is how a shelf becomes browsable, not how an item
        // becomes buyable: a clash must not throw away a whole import.
        const repo = categoryRepo();
        let first = true;
        repo.save = jest.fn(async (r: any) => {
            if (first) { first = false; throw new Error("duplicate key"); }
            repo.rows.push(r);
            return r;
        });
        svc.categoryRepo = repo;
        expect(await svc.ensureCategories(["Bad", "Good"], "grocery")).toBe(1);
        expect(repo.rows.map((r: any) => r.name)).toEqual(["Good"]);
    });
});

describe("registerImportedShelves", () => {
    it("reads the shelves off the products and files them by tier", async () => {
        const repo = categoryRepo();
        svc.categoryRepo = repo;
        svc.merchantProfileRepo = {
            find: jest.fn().mockResolvedValue([
                { userId: "g", conciergeTier: "grocery_retail" },
                { userId: "f", conciergeTier: "fast_food" },
            ]),
        };
        svc.productRepo = {
            find: jest.fn(async ({ where }: any) =>
                where.merchantId === "g"
                    ? [{ category: "Dairy & Eggs" }, { category: "Snacks" }]
                    : [{ category: "Burgers" }],
            ),
        };

        const out = await catalogueImportService.registerImportedShelves();
        expect(out).toEqual({ byType: { grocery: 2, food: 1 }, added: 3, shelves: 3 });
        expect(repo.rows.map((r: any) => [r.name, r.type])).toEqual([
            ["Dairy & Eggs", "grocery"],
            ["Snacks", "grocery"],
            ["Burgers", "food"],
        ]);
    });

    it("skips a storefront with no tier rather than guessing one", async () => {
        const repo = categoryRepo();
        svc.categoryRepo = repo;
        svc.merchantProfileRepo = {
            find: jest.fn().mockResolvedValue([{ userId: "x", conciergeTier: null }]),
        };
        svc.productRepo = { find: jest.fn().mockResolvedValue([{ category: "Whatever" }]) };

        expect(await catalogueImportService.registerImportedShelves())
            .toEqual({ byType: {}, added: 0, shelves: 0 });
    });

    it("is safe to press twice", async () => {
        const repo = categoryRepo();
        svc.categoryRepo = repo;
        svc.merchantProfileRepo = {
            find: jest.fn().mockResolvedValue([{ userId: "g", conciergeTier: "grocery_retail" }]),
        };
        svc.productRepo = { find: jest.fn().mockResolvedValue([{ category: "Snacks" }]) };

        expect((await catalogueImportService.registerImportedShelves()).added).toBe(1);
        expect((await catalogueImportService.registerImportedShelves()).added).toBe(0);
        expect(repo.rows).toHaveLength(1);
    });

    it("ignores products filed under nothing at all", async () => {
        const repo = categoryRepo();
        svc.categoryRepo = repo;
        svc.merchantProfileRepo = {
            find: jest.fn().mockResolvedValue([{ userId: "g", conciergeTier: "grocery_retail" }]),
        };
        svc.productRepo = {
            find: jest.fn().mockResolvedValue([{ category: null }, { category: "" }, { category: "Snacks" }]),
        };
        expect((await catalogueImportService.registerImportedShelves()).shelves).toBe(1);
    });
});
