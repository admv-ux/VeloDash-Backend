import {
    xmlEscape,
    slugify,
    productPath,
    buildSitemapXml,
    STATIC_PATHS,
    MAX_SITEMAP_URLS,
    SITEMAP_CACHE_MS,
    SitemapService,
} from "../src/services/shop/sitemap-service";

/**
 * The sitemap is the only thing telling a search engine the shop has 1,100
 * pages rather than one. A malformed file is rejected whole, and a file that
 * lists an order URL leaks a delivery address, so both are pinned here.
 */

describe("xmlEscape", () => {
    it("escapes all five XML characters", () => {
        expect(xmlEscape(`&<>"'`)).toBe("&amp;&lt;&gt;&quot;&apos;");
    });

    it("escapes ampersands before anything else, so entities are not doubled", () => {
        expect(xmlEscape("a & <b>")).toBe("a &amp; &lt;b&gt;");
        expect(xmlEscape("&amp;")).toBe("&amp;amp;");
    });

    it("leaves ordinary text alone", () => {
        expect(xmlEscape("Kitchen Scale 5kg")).toBe("Kitchen Scale 5kg");
    });
});

describe("slugify", () => {
    it("lowercases and hyphenates", () => {
        expect(slugify("Kitchen Scale")).toBe("kitchen-scale");
    });

    it("strips accents rather than the letters under them", () => {
        expect(slugify("Café Crème")).toBe("cafe-creme");
    });

    it("collapses punctuation into single hyphens", () => {
        expect(slugify("Men's  T-Shirt, 2-Pack!!")).toBe("men-s-t-shirt-2-pack");
    });

    it("never starts or ends with a hyphen", () => {
        expect(slugify("  --Wireless Mouse--  ")).toBe("wireless-mouse");
    });

    it("caps the length and does not leave a trailing hyphen behind", () => {
        const slug = slugify("a ".repeat(100));
        expect(slug.length).toBeLessThanOrEqual(70);
        expect(slug.endsWith("-")).toBe(false);
    });

    it("gives an empty string when there is nothing usable", () => {
        expect(slugify("!!!")).toBe("");
        expect(slugify("")).toBe("");
        expect(slugify(undefined as any)).toBe("");
    });

    it("only ever emits URL-safe characters", () => {
        for (const name of ["Ürün #4 (50% off)", "日本語", "A/B", "x+y=z"]) {
            expect(slugify(name)).toMatch(/^[a-z0-9-]*$/);
        }
    });
});

describe("productPath", () => {
    it("appends the slug after the id", () => {
        expect(productPath("abc-123", "Kitchen Scale")).toBe("/product/abc-123/kitchen-scale");
    });

    it("falls back to the bare id when the name slugs to nothing", () => {
        expect(productPath("abc-123", "???")).toBe("/product/abc-123");
    });
});

describe("buildSitemapXml", () => {
    it("emits a declaration and the sitemaps.org namespace", () => {
        const xml = buildSitemapXml([{ loc: "https://shopvelodash.com/" }]);
        expect(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>')).toBe(true);
        expect(xml).toContain('<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">');
        expect(xml.trimEnd().endsWith("</urlset>")).toBe(true);
    });

    it("writes one balanced url element per entry", () => {
        const xml = buildSitemapXml([
            { loc: "https://x/a" },
            { loc: "https://x/b" },
            { loc: "https://x/c" },
        ]);
        expect(xml.match(/<url>/g)).toHaveLength(3);
        expect(xml.match(/<\/url>/g)).toHaveLength(3);
    });

    it("includes the optional fields only when they are set", () => {
        const withAll = buildSitemapXml([
            { loc: "https://x/a", lastmod: "2026-12-13", changefreq: "daily", priority: "1.0" },
        ]);
        expect(withAll).toContain("<lastmod>2026-12-13</lastmod>");
        expect(withAll).toContain("<changefreq>daily</changefreq>");
        expect(withAll).toContain("<priority>1.0</priority>");

        const bare = buildSitemapXml([{ loc: "https://x/a", lastmod: null }]);
        expect(bare).not.toContain("<lastmod>");
        expect(bare).not.toContain("<changefreq>");
    });

    it("escapes the query ampersand that a category URL carries", () => {
        const xml = buildSitemapXml([{ loc: "https://x/browse?categoryId=1&page=2" }]);
        expect(xml).toContain("categoryId=1&amp;page=2");
        // A raw & in a sitemap makes the whole file unparseable.
        expect(/&(?!amp;|lt;|gt;|quot;|apos;)/.test(xml)).toBe(false);
    });

    it("is still a valid, empty urlset when there is nothing to list", () => {
        const xml = buildSitemapXml([]);
        expect(xml).toContain("<urlset");
        expect(xml).toContain("</urlset>");
        expect(xml).not.toContain("<url>");
    });
});

/** A service wired to fixtures instead of Postgres. */
function makeService(products: any[] = [], categories: any[] = []) {
    const svc = new SitemapService();
    (svc as any).categoryRepo = {
        find: jest.fn().mockResolvedValue(categories),
    };
    const qb: any = {
        select: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        orderBy: jest.fn().mockReturnThis(),
        addOrderBy: jest.fn().mockReturnThis(),
        take: jest.fn().mockReturnThis(),
        getMany: jest.fn().mockResolvedValue(products),
        getCount: jest.fn().mockResolvedValue(products.length),
    };
    (svc as any).productRepo = { createQueryBuilder: jest.fn(() => qb) };
    return { svc, qb };
}

const PRODUCTS = [
    { id: "p1", name: "Kitchen Scale", updatedAt: new Date("2026-12-01T10:00:00Z") },
    { id: "p2", name: "Café Crème Mug", updatedAt: new Date("2026-11-20T10:00:00Z") },
    { id: "p3", name: "???", updatedAt: null },
];
const CATEGORIES = [
    { zendropCategoryId: 11, name: "Home", updatedAt: new Date("2026-12-05T10:00:00Z") },
    { zendropCategoryId: 22, name: "Kitchen", updatedAt: new Date("2026-12-06T10:00:00Z") },
];

describe("SitemapService.entries", () => {
    it("lists the homepage first, absolute", async () => {
        const { svc } = makeService(PRODUCTS, CATEGORIES);
        const entries = await svc.entries("https://shopvelodash.com");
        expect(entries[0].loc).toBe("https://shopvelodash.com/");
    });

    it("tolerates a base URL with a trailing slash", async () => {
        const { svc } = makeService([], []);
        const entries = await svc.entries("https://shopvelodash.com/");
        expect(entries[0].loc).toBe("https://shopvelodash.com/");
        expect(entries.every((e) => !e.loc.includes("//browse"))).toBe(true);
    });

    it("lists every static page", async () => {
        const { svc } = makeService([], []);
        const entries = await svc.entries("https://shopvelodash.com");
        expect(entries).toHaveLength(STATIC_PATHS.length);
        for (const p of ["/", "/browse", "/same-day", "/shipping", "/sell"]) {
            expect(entries.some((e) => e.loc === `https://shopvelodash.com${p}`)).toBe(true);
        }
    });

    it("never lists the cart or an order", async () => {
        const { svc } = makeService(PRODUCTS, CATEGORIES);
        const entries = await svc.entries("https://shopvelodash.com");
        expect(entries.some((e) => e.loc.includes("/cart"))).toBe(false);
        expect(entries.some((e) => e.loc.includes("/order"))).toBe(false);
    });

    it("lists each carried category as a browse filter", async () => {
        const { svc } = makeService([], CATEGORIES);
        const entries = await svc.entries("https://shopvelodash.com");
        expect(entries.some((e) => e.loc === "https://shopvelodash.com/browse?categoryId=11")).toBe(true);
        expect(entries.some((e) => e.loc === "https://shopvelodash.com/browse?categoryId=22")).toBe(true);
    });

    it("asks for carried categories only", async () => {
        const { svc } = makeService([], CATEGORIES);
        await svc.entries("https://shopvelodash.com");
        expect((svc as any).categoryRepo.find).toHaveBeenCalledWith(
            expect.objectContaining({ where: { isCarried: true } }),
        );
    });

    it("lists each product at its slugged path", async () => {
        const { svc } = makeService(PRODUCTS, []);
        const entries = await svc.entries("https://shopvelodash.com");
        expect(entries.some((e) => e.loc === "https://shopvelodash.com/product/p1/kitchen-scale")).toBe(true);
        expect(entries.some((e) => e.loc === "https://shopvelodash.com/product/p2/cafe-creme-mug")).toBe(true);
        // No slug to be had, so the bare id, not a dangling slash.
        expect(entries.some((e) => e.loc === "https://shopvelodash.com/product/p3")).toBe(true);
    });

    it("gates products on both isActive and isFulfillable", async () => {
        const { svc, qb } = makeService(PRODUCTS, []);
        await svc.entries("https://shopvelodash.com");
        expect(qb.where).toHaveBeenCalledWith("p.isActive = true AND p.isFulfillable = true");
    });

    it("writes lastmod as a plain date, and omits it when there is none", async () => {
        const { svc } = makeService(PRODUCTS, []);
        const entries = await svc.entries("https://shopvelodash.com");
        const p1 = entries.find((e) => e.loc.endsWith("/kitchen-scale"));
        expect(p1?.lastmod).toBe("2026-12-01");
        const p3 = entries.find((e) => e.loc.endsWith("/product/p3"));
        expect(p3?.lastmod).toBeNull();
    });

    it("survives an unparseable date rather than emitting Invalid Date", async () => {
        const { svc } = makeService([{ id: "p9", name: "Thing", updatedAt: "not a date" }], []);
        const entries = await svc.entries("https://shopvelodash.com");
        const p = entries.find((e) => e.loc.includes("/product/p9"));
        expect(p?.lastmod).toBeNull();
        expect(buildSitemapXml(entries)).not.toContain("Invalid");
    });

    it("takes the newest products first, capped at the per-file limit", async () => {
        const { svc, qb } = makeService(PRODUCTS, []);
        await svc.entries("https://shopvelodash.com");
        expect(qb.orderBy).toHaveBeenCalledWith("p.createdAt", "DESC");
        expect(qb.take).toHaveBeenCalledWith(MAX_SITEMAP_URLS);
    });

    it("truncates to the limit when categories push it over", async () => {
        const many = Array.from({ length: MAX_SITEMAP_URLS }, (_, i) => ({
            id: `p${i}`,
            name: `Item ${i}`,
            updatedAt: null,
        }));
        const { svc } = makeService(many, CATEGORIES);
        const entries = await svc.entries("https://shopvelodash.com");
        expect(entries).toHaveLength(MAX_SITEMAP_URLS);
        // Truncation drops the tail, so the homepage is still in there.
        expect(entries[0].loc).toBe("https://shopvelodash.com/");
    });
});

describe("SitemapService.xml", () => {
    it("builds valid XML holding every URL", async () => {
        const { svc } = makeService(PRODUCTS, CATEGORIES);
        const { xml, urls, cached } = await svc.xml("https://shopvelodash.com");
        expect(cached).toBe(false);
        expect(urls).toBe(STATIC_PATHS.length + CATEGORIES.length + PRODUCTS.length);
        expect(xml.match(/<url>/g)).toHaveLength(urls);
        expect(/&(?!amp;|lt;|gt;|quot;|apos;)/.test(xml)).toBe(false);
    });

    it("serves the cached file on the next call", async () => {
        const { svc } = makeService(PRODUCTS, CATEGORIES);
        const first = await svc.xml("https://shopvelodash.com");
        const second = await svc.xml("https://shopvelodash.com");
        expect(second.cached).toBe(true);
        expect(second.xml).toBe(first.xml);
        expect((svc as any).categoryRepo.find).toHaveBeenCalledTimes(1);
    });

    it("rebuilds after clearCache", async () => {
        const { svc } = makeService(PRODUCTS, CATEGORIES);
        await svc.xml("https://shopvelodash.com");
        svc.clearCache();
        const again = await svc.xml("https://shopvelodash.com");
        expect(again.cached).toBe(false);
        expect((svc as any).categoryRepo.find).toHaveBeenCalledTimes(2);
    });

    it("does not serve one host's file for another", async () => {
        const { svc } = makeService(PRODUCTS, []);
        await svc.xml("https://shopvelodash.com");
        const other = await svc.xml("https://staging.shopvelodash.com");
        expect(other.cached).toBe(false);
        expect(other.xml).toContain("https://staging.shopvelodash.com/");
    });

    it("rebuilds once the cache window has passed", async () => {
        const { svc } = makeService(PRODUCTS, []);
        await svc.xml("https://shopvelodash.com");
        const spy = jest.spyOn(Date, "now").mockReturnValue(Date.now() + SITEMAP_CACHE_MS + 1);
        try {
            expect((await svc.xml("https://shopvelodash.com")).cached).toBe(false);
        } finally {
            spy.mockRestore();
        }
    });
});

describe("SitemapService.stats", () => {
    it("counts what the sitemap would hold", async () => {
        const { svc } = makeService(PRODUCTS, CATEGORIES);
        const stats = await svc.stats();
        expect(stats.products).toBe(PRODUCTS.length);
        expect(stats.categories).toBe(CATEGORIES.length);
        expect(stats.urls).toBe(STATIC_PATHS.length + CATEGORIES.length + PRODUCTS.length);
        expect(stats.cacheTtlSeconds).toBe(SITEMAP_CACHE_MS / 1000);
    });

    it("reports no build time until one has been built", async () => {
        const { svc } = makeService(PRODUCTS, CATEGORIES);
        expect((await svc.stats()).builtAt).toBeNull();
        await svc.xml("https://shopvelodash.com");
        expect((await svc.stats()).builtAt).not.toBeNull();
    });
});
