import { ProductService } from "../src/services/product-service";
import { nearbyZipRule, LAUNCH_AREAS, zipsAreNear } from "../src/config/concierge-chains";
import { categoryTypeForTier, categorySlug } from "../src/services/catalogue-import-service";
import { ConciergeTier } from "../src/config/concierge-chains";

/**
 * A concierge storefront is a shop we walk into, and it carries a zip
 * instead of coordinates. The radius filter waves anything without
 * coordinates through, which is right for a new seller who has not set a
 * location and catastrophically wrong here: a Walmart in Burbank was
 * listed on a shelf in Florida, and a shopper could have ordered from it.
 */

function harness() {
    const svc = Object.create(ProductService.prototype) as any;
    const wheres: Array<{ sql: string; params: any }> = [];
    const qb: any = {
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
    svc.productRepo = { createQueryBuilder: () => qb };
    svc.productCategoryRepo = { find: async () => [], findOne: async () => null };
    return { svc, wheres };
}

const conciergeClause = (wheres: Array<{ sql: string; params: any }>) =>
    wheres.find((w) => w.sql.includes("fulfillmentType"));

describe("nearbyZipRule", () => {
    it("matches the zip itself", () => {
        expect(nearbyZipRule("90015")!.zips).toContain("90015");
    });

    it("opens a whole launch area to each of its zips", () => {
        const la = LAUNCH_AREAS.find((a) => a.city === "Los Angeles")!;
        const rule = nearbyZipRule("90015")!;
        for (const z of la.zips) expect(rule.zips).toContain(z);
    });

    it("carries the first three digits for everything outside an area", () => {
        expect(nearbyZipRule("32702")!.prefix).toBe("327");
    });

    it("agrees with the rule dispatch uses, pair by pair", () => {
        const pairs: Array<[string, string]> = [
            ["90015", "90028"],   // same launch area
            ["32702", "32703"],   // same prefix
            ["90015", "90015"],   // identical
        ];
        for (const [a, b] of pairs) {
            const rule = nearbyZipRule(a)!;
            const near = rule.zips.includes(b) || b.slice(0, 3) === rule.prefix;
            expect(near).toBe(zipsAreNear(a, b));
        }
    });

    it("keeps Burbank away from Apopka, which is the whole point", () => {
        const rule = nearbyZipRule("32702")!;
        expect(rule.zips).not.toContain("91502");
        expect("91502".slice(0, 3)).not.toBe(rule.prefix);
        expect(zipsAreNear("32702", "91502")).toBe(false);
    });

    it("refuses anything that is not a five digit zip", () => {
        expect(nearbyZipRule("")).toBeNull();
        expect(nearbyZipRule(null)).toBeNull();
        expect(nearbyZipRule("abcde")).toBeNull();
        expect(nearbyZipRule("1234")).toBeNull();
    });

    it("takes the five digits out of a zip+4", () => {
        expect(nearbyZipRule("90015-1234")!.zips).toContain("90015");
    });
});

describe("listing products near a shopper", () => {
    it("lets a concierge store through only when its zip is near", async () => {
        const { svc, wheres } = harness();
        await svc.getProducts({ zip: "32702" });
        const clause = conciergeClause(wheres)!;
        expect(clause.sql).toContain("storeZipCode");
        expect(clause.params.nearZips).toContain("32702");
        expect(clause.params.zipPrefix).toBe("327");
    });

    it("hides every concierge store when the shopper's zip is unknown", async () => {
        const { svc, wheres } = harness();
        await svc.getProducts({});
        const clause = conciergeClause(wheres)!;
        // Fails CLOSED. A store we cannot prove is near is one we cannot
        // get to them today, which is the entire promise of Same Day.
        expect(clause.sql).toContain("<> :conciergeType");
        expect(clause.sql).not.toContain("storeZipCode");
    });

    it("hides them for a zip that is not a zip at all", async () => {
        const { svc, wheres } = harness();
        await svc.getProducts({ zip: "not-a-zip" });
        expect(conciergeClause(wheres)!.sql).not.toContain("storeZipCode");
    });

    it("never hides an ordinary merchant, with or without a zip", async () => {
        for (const zip of ["32702", undefined]) {
            const { svc, wheres } = harness();
            await svc.getProducts({ zip });
            const clause = conciergeClause(wheres)!;
            expect(clause.sql).toContain("merchant_direct");
            expect(clause.params.conciergeType).toBe("concierge_pickup");
        }
    });

    it("never hides a shop on its own page, zip or no zip", async () => {
        // The shopper got to that page from a list that already applied the
        // rule. Applying it again there would leave the store page blank.
        for (const zip of ["99999", undefined]) {
            const { svc, wheres } = harness();
            await svc.getProducts({ merchantId: "store-1", zip });
            expect(conciergeClause(wheres)).toBeUndefined();
        }
    });

    it("keeps the distance filter for merchants that do have coordinates", async () => {
        const { svc, wheres } = harness();
        await svc.getProducts({ lat: 28.6, lng: -81.5, radiusKm: 20, zip: "32702" });
        expect(wheres.some((w) => w.sql.includes("6371 * acos"))).toBe(true);
        expect(conciergeClause(wheres)).toBeDefined();
    });
});

describe("which screen an imported shelf lands on", () => {
    it("files each tier under the screen that asks for it", () => {
        expect(categoryTypeForTier(ConciergeTier.GROCERY_RETAIL)).toBe("grocery");
        expect(categoryTypeForTier(ConciergeTier.FAST_FOOD)).toBe("food");
        expect(categoryTypeForTier(ConciergeTier.PHARMACY_OTC)).toBe("pharmacy");
    });

    it("does not guess for a storefront with no tier", () => {
        // Guessing "grocery" would drop a random import onto the grocery
        // screen. Marketplace is where an untyped listing already lives.
        expect(categoryTypeForTier(null)).toBe("marketplace");
        expect(categoryTypeForTier(undefined)).toBe("marketplace");
    });

    it("slugs a shelf name into something a URL can carry", () => {
        expect(categorySlug("Dairy & Eggs")).toBe("dairy-and-eggs");
        expect(categorySlug("Fresh Produce")).toBe("fresh-produce");
        expect(categorySlug("Health & Beauty / OTC")).toBe("health-and-beauty-otc");
        expect(categorySlug("  Snacks  ")).toBe("snacks");
    });

    it("gives nothing back for a name with no letters in it", () => {
        expect(categorySlug("---")).toBe("");
        expect(categorySlug("")).toBe("");
    });
});
