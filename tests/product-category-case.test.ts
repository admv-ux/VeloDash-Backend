import { ProductService } from "../src/services/product-service";

/**
 * product.category is free text a merchant typed; the category slugs it is
 * matched against are lower case. 190 of the 238 live listings were stored
 * as "Marketplace", "Food" or "Pharmacy" and therefore matched nothing, so
 * four out of every five products were invisible in every category filtered
 * screen in the app. The match must never be case sensitive again.
 */

function harness(
    slugs: string[],
    rows?: Array<{ slug: string; name?: string }>,
    one: any = null,
    shelves: Array<{ category: string; tier: string }> = [],
) {
    const svc = Object.create(ProductService.prototype) as any;
    const wheres: Array<{ sql: string; params: any }> = [];
    const qb: any = {
        select: () => qb,
        addSelect: () => qb,
        innerJoin: () => qb,
        leftJoinAndSelect: () => qb,
        where: () => qb,
        andWhere: (sql: string, params?: any) => {
            wheres.push({ sql, params });
            return qb;
        },
        orderBy: () => qb,
        addOrderBy: () => qb,
        skip: () => qb,
        take: () => qb,
        getManyAndCount: async () => [[], 0],
    };
    const queries: Array<{ sql: string; params: any[] }> = [];
    svc.productRepo = {
        createQueryBuilder: () => qb,
        query: async (sql: string, params: any[]) => {
            queries.push({ sql, params });
            return shelves;
        },
    };
    svc.productCategoryRepo = {
        find: async () => rows ?? slugs.map((slug) => ({ slug })),
        findOne: async () => one,
    };
    return { svc, wheres, queries };
}

const categoryClause = (wheres: Array<{ sql: string; params: any }>) =>
    wheres.find((w) => w.sql.includes("LOWER(product.category)"));

describe("filtering products by category", () => {
    it("lowercases both sides for a single category", async () => {
        const { svc, wheres } = harness(["marketplace"]);
        await svc.getProducts({ category: "marketplace" });
        const clause = categoryClause(wheres);
        expect(clause!.sql).toContain("LOWER(product.category)");
        expect(clause!.params.category).toBe("marketplace");
    });

    it("lowercases every slug when a type expands to several", async () => {
        const { svc, wheres } = harness(["Marketplace", "Food", "Pharmacy"]);
        await svc.getProducts({ category: "product" });
        const clause = categoryClause(wheres);
        expect(clause!.sql).toContain("LOWER(product.category)");
        expect(clause!.params.categorySlugs).toEqual(["marketplace", "food", "pharmacy"]);
    });

    it("matches a Title Case slug that is not a known type", async () => {
        const { svc, wheres } = harness([]);
        await svc.getProducts({ category: "Marketplace" });
        const clause = categoryClause(wheres);
        expect(clause!.sql).toContain("LOWER(product.category)");
        expect(clause!.params.category).toBe("marketplace");
    });

    it("adds no category clause at all when none is asked for", async () => {
        const { svc, wheres } = harness(["marketplace"]);
        await svc.getProducts({});
        expect(categoryClause(wheres)).toBeUndefined();
    });
});

/**
 * A shelf arrives from a scrape as free text ("Dairy & Eggs") while its
 * category row is slugged ("dairy-eggs"). Matching only the slug made every
 * imported grocery item invisible on the grocery screen, even though the
 * same items answered perfectly to the category route. Both have to match.
 */
describe("matching a category by its display name as well as its slug", () => {
    it("expands a type to every slug AND every name", async () => {
        const { svc, wheres } = harness([], [
            { slug: "dairy-eggs", name: "Dairy & Eggs" },
            { slug: "fresh-produce", name: "Fresh Produce" },
        ]);
        await svc.getProducts({ category: "grocery" });
        const clause = categoryClause(wheres);
        expect(clause!.params.categorySlugs).toEqual([
            "dairy-eggs", "dairy & eggs", "fresh-produce", "fresh produce",
        ]);
    });

    it("looks one category up by slug and matches its name too", async () => {
        const { svc, wheres } = harness([], undefined, { slug: "dairy-eggs", name: "Dairy & Eggs" });
        await svc.getProducts({ category: "dairy-eggs" });
        const clause = categoryClause(wheres);
        expect(clause!.params.categorySlugs).toEqual(["dairy-eggs", "dairy & eggs"]);
    });

    it("still matches an unregistered category on its own text", async () => {
        const { svc, wheres } = harness([], undefined, null);
        await svc.getProducts({ category: "Dairy & Eggs" });
        const clause = categoryClause(wheres);
        expect(clause!.params.category).toBe("dairy & eggs");
    });

    it("drops a row with no name rather than matching an empty string", async () => {
        const { svc, wheres } = harness([], [{ slug: "snacks" }]);
        await svc.getProducts({ category: "grocery" });
        const clause = categoryClause(wheres);
        expect(clause!.params.category).toBe("snacks");
    });
});

/**
 * A shelf with no category row behind it is still a shelf.
 *
 * The screens ask by TYPE and the type lives on the category row, so a
 * catalogue imported before imports registered their own shelves left the
 * grocery screen resolving to nothing and coming back empty with the items
 * sitting right there. Reading the shelves off the products themselves
 * means nothing is ever unreachable, registered or not.
 */
describe("shelves a concierge store stocks but nobody registered", () => {
    const shelf = (category: string, tier = "grocery_retail") => ({ category, tier });

    it("finds a grocery shelf that has no category row", async () => {
        const { svc, wheres } = harness([], [], null, [shelf("Dairy & Eggs"), shelf("Snacks")]);
        await svc.getProducts({ category: "grocery" });
        expect(categoryClause(wheres)!.params.categorySlugs).toEqual(["dairy & eggs", "snacks"]);
    });

    it("adds them to the registered rows rather than replacing them", async () => {
        const { svc, wheres } = harness([], [{ slug: "snacks", name: "Snacks" }], null, [
            shelf("Dairy & Eggs"),
            shelf("Snacks"),
        ]);
        await svc.getProducts({ category: "grocery" });
        const got = categoryClause(wheres)!.params.categorySlugs;
        expect(got).toContain("snacks");
        expect(got).toContain("dairy & eggs");
        // "Snacks" is both a row name and a shelf: once, not twice.
        expect(got.filter((v: string) => v === "snacks")).toHaveLength(1);
    });

    it("keeps each screen to its own tier", async () => {
        const { svc, wheres } = harness([], [], null, [shelf("Burgers", "fast_food")]);
        await svc.getProducts({ category: "food" });
        expect(categoryClause(wheres)!.params.category).toBe("burgers");
    });

    it("asks for nothing when the type is not a concierge screen", async () => {
        const { svc, wheres } = harness(["marketplace"], undefined, null, [shelf("Dairy & Eggs")]);
        await svc.getProducts({ category: "marketplace" });
        // Only the registered row: a grocery shelf is not a marketplace shelf.
        expect(categoryClause(wheres)!.params.category).toBe("marketplace");
    });
});

describe("the category list the screens draw their chips from", () => {
    function listHarness(
        active: Array<{ id: string; slug: string; name: string; type: string; isActive: boolean }>,
        shelves: Array<{ category: string; tier: string }>,
    ) {
        const svc = Object.create(ProductService.prototype) as any;
        svc.productRepo = { query: async () => shelves };
        svc.productCategoryRepo = { find: async ({ where }: any) => (where.isActive ? active : []) };
        return svc;
    }

    const row = (slug: string, name: string, type: string) => ({
        id: slug,
        slug,
        name,
        type,
        isActive: true,
    });

    it("offers an unregistered shelf under the screen its store belongs to", async () => {
        const svc = listHarness(
            [row("marketplace", "Marketplace", "marketplace")],
            [{ category: "Dairy & Eggs", tier: "grocery_retail" }],
        );
        const got = await svc.getAvailableCategories();
        const derived = got.find((c: any) => c.name === "Dairy & Eggs");
        expect(derived).toEqual({
            id: "Dairy & Eggs",
            slug: "Dairy & Eggs",
            name: "Dairy & Eggs",
            icon: null,
            type: "grocery",
            isActive: true,
        });
    });

    it("never lists a shelf twice when its row already exists", async () => {
        const svc = listHarness(
            [row("dairy-and-eggs", "Dairy & Eggs", "grocery")],
            [{ category: "Dairy & Eggs", tier: "grocery_retail" }],
        );
        const got = await svc.getAvailableCategories();
        expect(got.filter((c: any) => c.name === "Dairy & Eggs")).toHaveLength(1);
        expect(got[0].id).toBe("dairy-and-eggs");
    });

    it("matches an existing row whatever its case", async () => {
        const svc = listHarness(
            [row("snacks", "snacks", "grocery")],
            [{ category: "Snacks", tier: "grocery_retail" }],
        );
        const got = await svc.getAvailableCategories();
        expect(got).toHaveLength(1);
    });

    it("skips a store with a tier nobody recognises", async () => {
        const svc = listHarness(
            [row("marketplace", "Marketplace", "marketplace")],
            [{ category: "Mystery", tier: "unknown_tier" }],
        );
        const got = await svc.getAvailableCategories();
        expect(got).toHaveLength(1);
    });
});

/**
 * The shelf query is written out rather than built: the query builder put
 * DISTINCT where Postgres would not take it and every products call returned
 * a 500 until it was replaced. These pin the shape of what replaced it.
 */
describe("the shelf query itself", () => {
    it("asks for one tier with exactly the parameters its placeholders use", async () => {
        const { svc, queries } = harness([], [], null, [
            { category: "Dairy & Eggs", tier: "grocery_retail" },
        ]);
        await svc.getProducts({ category: "grocery" });
        expect(queries).toHaveLength(1);
        const { sql, params } = queries[0];
        expect(sql).toContain("$2");
        expect(params).toEqual(["concierge_pickup", "grocery_retail"]);
    });

    it("leaves the tier clause out, and its parameter with it, for the chip list", async () => {
        const svc = Object.create(ProductService.prototype) as any;
        const seen: Array<{ sql: string; params: any[] }> = [];
        svc.productRepo = {
            query: async (sql: string, params: any[]) => {
                seen.push({ sql, params });
                return [];
            },
        };
        svc.productCategoryRepo = {
            find: async ({ where }: any) => (where.isActive ? [{ id: "x", slug: "x", name: "X", type: "marketplace", isActive: true }] : []),
        };
        await svc.getAvailableCategories();
        expect(seen).toHaveLength(1);
        expect(seen[0].sql).not.toContain("$2");
        expect(seen[0].params).toEqual(["concierge_pickup"]);
    });

    it("never puts DISTINCT anywhere but the front of the select", async () => {
        const { svc, queries } = harness([], [], null, []);
        await svc.getProducts({ category: "grocery" });
        const sql = queries[0].sql.replace(/\s+/g, " ").trim();
        expect(sql.startsWith("SELECT DISTINCT ")).toBe(true);
        expect(sql.slice("SELECT DISTINCT ".length)).not.toMatch(/DISTINCT/);
    });

    it("asks nothing at all for a type that is not a concierge screen", async () => {
        const { svc, queries } = harness(["marketplace"]);
        await svc.getProducts({ category: "marketplace" });
        expect(queries).toHaveLength(0);
    });
});
