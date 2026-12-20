import axios from "axios";
import {
    PrerenderService,
    SEO_END,
    SEO_START,
    SHELL_CACHE_MS,
    buildHead,
    clamp,
    htmlEscape,
    productJsonLd,
} from "../src/services/shop/prerender-service";
import { ShopCatalogService } from "../src/services/shop/shop-catalog-service";

jest.mock("axios");
const mockedAxios = axios as jest.Mocked<typeof axios>;

/**
 * The head tags a crawler that does not run JavaScript is served.
 *
 * Everything here exists because one file used to be served for all 1,533
 * URLs on the shop. The tests worth having are the ones that stop a wrong
 * page being advertised: a title that belongs to another product, a canonical
 * on a page that must not be indexed, or a 200 for a product that is gone.
 */

const SITE = "https://shopvelodash.com";

const SHELL = [
    "<!doctype html><html><head>",
    SEO_START,
    "<title>VeloDash Shop</title>",
    '<meta name="description" content="default" />',
    SEO_END,
    '<link rel="icon" href="/velo-mark.png" />',
    "</head><body><div id=\"root\"></div></body></html>",
].join("\n");

const product = (over: any = {}): any => ({
    id: "9f1b0f4e-0000-4000-8000-000000000001",
    name: "Silicone Utensil Set",
    description: "A six piece set that will not scratch a pan.",
    image: "https://cdn.example.com/a.jpg",
    images: ["https://cdn.example.com/a.jpg"],
    price: 40.99,
    currency: "USD",
    categoryId: 11,
    categoryName: "Kitchen & Dining",
    inStock: true,
    variantCount: 1,
    variants: [{ id: "v1", title: "Default", price: 40.99, image: null, inStock: true }],
    ...over,
});

const wire = (opts: { product?: any; list?: any; categories?: any[] } = {}) => {
    mockedAxios.get.mockResolvedValue({ data: SHELL } as any);
    jest.spyOn(ShopCatalogService.prototype, "getById")
        .mockResolvedValue(opts.product === undefined ? product() : opts.product);
    jest.spyOn(ShopCatalogService.prototype, "list")
        .mockResolvedValue(opts.list || { total: 0, page: 1, limit: 24, products: [] });
    jest.spyOn(ShopCatalogService.prototype, "categories")
        .mockResolvedValue(opts.categories || []);
    return new PrerenderService();
};

afterEach(() => {
    jest.restoreAllMocks();
    mockedAxios.get.mockReset();
});

describe("htmlEscape and clamp", () => {
    it("escapes what would break out of an attribute", () => {
        expect(htmlEscape('Pots & Pans "Deluxe" <set>')).toBe("Pots &amp; Pans &quot;Deluxe&quot; &lt;set&gt;");
    });

    it("survives a missing value", () => {
        expect(htmlEscape(null as any)).toBe("");
        expect(htmlEscape(undefined as any)).toBe("");
    });

    it("trims a description to what a search result shows, at a word", () => {
        const long = `${"word ".repeat(60)}end`;
        const out = clamp(long);
        expect(out.length).toBeLessThanOrEqual(160);
        expect(out.endsWith("…")).toBe(true);
        expect(out).not.toMatch(/wor…$/);
    });

    it("strips markup out of a supplier description", () => {
        expect(clamp("<p>Six pieces</p><br/>No scratching")).toBe("Six pieces No scratching");
    });
});

describe("buildHead", () => {
    it("writes every tag on every page, so none can be left behind", () => {
        const head = buildHead({ title: "A product", path: "/product/1" }, SITE);
        for (const key of [
            "<title>", 'name="description"', 'name="robots"', 'property="og:title"',
            'property="og:description"', 'property="og:url"', 'property="og:image"',
            'name="twitter:card"', 'name="twitter:title"', 'name="twitter:image"',
        ]) {
            expect(head).toContain(key);
        }
    });

    it("appends the site name exactly once", () => {
        expect(buildHead({ title: "Silicone Utensil Set" }, SITE))
            .toContain("<title>Silicone Utensil Set | VeloDash Shop</title>");
        expect(buildHead({ title: "" }, SITE)).toContain("<title>VeloDash Shop</title>");
    });

    it("escapes a product name with an ampersand in it", () => {
        const head = buildHead({ title: 'Pots & Pans "Deluxe"' }, SITE);
        expect(head).toContain("<title>Pots &amp; Pans &quot;Deluxe&quot; | VeloDash Shop</title>");
        expect(head).not.toContain('"Deluxe"');
    });

    it("makes every URL absolute on the storefront host", () => {
        const head = buildHead({ title: "x", path: "/browse?categoryId=4", image: "/a.png" }, SITE);
        expect(head).toContain(`content="${SITE}/browse?categoryId=4"`);
        expect(head).toContain(`content="${SITE}/a.png"`);
    });

    it("leaves an absolute image URL alone", () => {
        expect(buildHead({ title: "x", image: "https://cdn.example.com/a.jpg" }, SITE))
            .toContain('content="https://cdn.example.com/a.jpg"');
    });

    it("falls back to the wordmark when a product has no image", () => {
        expect(buildHead({ title: "x" }, SITE)).toContain(`content="${SITE}/velo-wordmark.png"`);
    });

    it("gives an indexable page exactly one canonical", () => {
        const head = buildHead({ title: "x", path: "/browse" }, SITE);
        expect(head.match(/rel="canonical"/g)).toHaveLength(1);
        expect(head).toContain('content="index, follow"');
    });

    it("gives a noindex page no canonical at all", () => {
        const head = buildHead({ title: "x", path: "/browse", noindex: true }, SITE);
        expect(head).not.toContain("canonical");
        expect(head).toContain('content="noindex, nofollow"');
    });

    it("marks its canonical so the client updates it instead of adding a second", () => {
        expect(buildHead({ title: "x", path: "/" }, SITE)).toContain('rel="canonical" data-seo="1"');
    });

    it("cannot be closed early by a closing script tag inside the data", () => {
        const head = buildHead(
            { title: "x", jsonLd: [{ name: "Hack </script><script>alert(1)</script>" }] },
            SITE,
        );
        expect(head).not.toContain("</script><script>");
        expect(head).toContain("<\\/script>");
        // Exactly one closing tag, the one this block wrote. Only a closing
        // tag can end a script element, so an opening tag left inside the
        // JSON string is inert.
        expect(head.match(/<\/script>/g)).toHaveLength(1);
    });

    it("drops an empty structured data block rather than emitting null", () => {
        const head = buildHead({ title: "x", jsonLd: [null, undefined, 0] }, SITE);
        expect(head).not.toContain("<script");
    });

    it("is wrapped in the markers the shell is replaced between", () => {
        const head = buildHead({ title: "x" }, SITE);
        expect(head.startsWith(SEO_START)).toBe(true);
        expect(head.trimEnd().endsWith(SEO_END)).toBe(true);
    });
});

describe("productJsonLd", () => {
    it("prices a single variant as an Offer with the page's own price", () => {
        const block: any = productJsonLd(product(), SITE);
        expect(block.offers["@type"]).toBe("Offer");
        expect(block.offers.price).toBe("40.99");
        expect(block.offers.availability).toBe("https://schema.org/InStock");
    });

    it("prices several variants as an AggregateOffer across the real range", () => {
        const block: any = productJsonLd(product({
            variants: [
                { id: "a", title: "S", price: 12.5, image: null, inStock: true },
                { id: "b", title: "L", price: 30, image: null, inStock: true },
            ],
        }), SITE);
        expect(block.offers["@type"]).toBe("AggregateOffer");
        expect(block.offers.lowPrice).toBe("12.50");
        expect(block.offers.highPrice).toBe("30.00");
        expect(block.offers.offerCount).toBe(2);
    });

    it("says out of stock when it is out of stock", () => {
        const block: any = productJsonLd(product({ inStock: false }), SITE);
        expect(block.offers.availability).toBe("https://schema.org/OutOfStock");
    });

    it("claims free delivery for the United States only", () => {
        const block: any = productJsonLd(product(), SITE);
        expect(block.offers.shippingDetails.shippingDestination.addressCountry).toBe("US");
        expect(block.offers.shippingDetails.shippingRate.value).toBe("0.00");
    });

    it("points the offer at the slugged product URL, as the canonical does", () => {
        const block: any = productJsonLd(product(), SITE);
        expect(block.offers.url).toBe(`${SITE}/product/${product().id}/silicone-utensil-set`);
    });
});

describe("PrerenderService.render", () => {
    it("fills a product page with that product's own title and price", async () => {
        const service = wire();
        const result = await service.render(`/product/${product().id}/silicone-utensil-set`, {}, SITE);
        expect(result?.status).toBe(200);
        expect(result?.html).toContain("<title>Silicone Utensil Set | VeloDash Shop</title>");
        expect(result?.html).toContain('"price":"40.99"');
        expect(result?.html).toContain('"@type":"Product"');
        expect(result?.html).not.toContain("<title>VeloDash Shop</title>");
    });

    it("keeps everything outside the markers exactly as the build left it", async () => {
        const service = wire();
        const result = await service.render(`/product/${product().id}`, {}, SITE);
        expect(result?.html).toContain('<link rel="icon" href="/velo-mark.png" />');
        expect(result?.html).toContain('<div id="root"></div>');
        expect(result?.html.startsWith("<!doctype html>")).toBe(true);
        // The markers stay: they are what a later pass finds the region by,
        // and they cost a crawler nothing.
        expect(result?.html.match(new RegExp(SEO_START, "g"))).toHaveLength(1);
    });

    it("canonicalises the bare product URL to the slugged one", async () => {
        const service = wire();
        const result = await service.render(`/product/${product().id}`, {}, SITE);
        expect(result?.html).toContain(`href="${SITE}/product/${product().id}/silicone-utensil-set"`);
    });

    it("answers 404 and noindex for a product that is gone", async () => {
        const service = wire({ product: null });
        const result = await service.render("/product/does-not-exist", {}, SITE);
        expect(result?.status).toBe(404);
        expect(result?.html).toContain('content="noindex, nofollow"');
        expect(result?.html).not.toContain("canonical");
    });

    it("describes a category page by its own count and cheapest price", async () => {
        const service = wire({
            categories: [{ id: 11, name: "Kitchen & Dining", parentId: null, count: 26 }],
            list: { total: 26, page: 1, limit: 24, products: [product({ price: 12.5 })] },
        });
        const result = await service.render("/browse", { categoryId: "11" }, SITE);
        expect(result?.html).toContain("Kitchen &amp; Dining, 26 products from $12.50");
        expect(result?.html).toContain('"@type":"ItemList"');
        expect(result?.html).toContain(`href="${SITE}/browse?categoryId=11"`);
    });

    it("keeps a search or a price slice out of the index", async () => {
        const service = wire({ list: { total: 3, page: 1, limit: 24, products: [product()] } });
        for (const query of [{ search: "pan" }, { minPrice: "10" }, { sort: "price_asc" }]) {
            const result = await service.render("/browse", query, SITE);
            expect(result?.html).toContain('content="noindex, nofollow"');
        }
    });

    it("canonicalises page 2 to itself, not to page 1", async () => {
        const service = wire({
            categories: [{ id: 11, name: "Kitchen & Dining", parentId: null, count: 26 }],
            list: { total: 26, page: 2, limit: 24, products: [product()] },
        });
        const result = await service.render("/browse", { categoryId: "11", page: "2" }, SITE);
        // An ampersand in an href is escaped, which is what makes it valid HTML.
        expect(result?.html).toContain(`href="${SITE}/browse?categoryId=11&amp;page=2"`);
        expect(result?.html).toContain("(page 2) | VeloDash Shop");
    });

    it("gives the homepage the shop's own description and OnlineStore data", async () => {
        const service = wire();
        const result = await service.render("/", {}, SITE);
        expect(result?.html).toContain("Thousands of products, delivered to your door | VeloDash Shop");
        expect(result?.html).toContain('"@type":"OnlineStore"');
    });

    it("gives the static pages a title of their own", async () => {
        const service = wire();
        expect((await service.render("/shipping", {}, SITE))?.html)
            .toContain("Shipping, duty and delivery times | VeloDash Shop");
        expect((await service.render("/sell", {}, SITE))?.html)
            .toContain("Sell with VeloDash | VeloDash Shop");
        expect((await service.render("/same-day", {}, SITE))?.html)
            .toContain("Same Day delivery from shops near you | VeloDash Shop");
    });

    it("treats a trailing slash as the same page", async () => {
        const service = wire();
        expect((await service.render("/shipping/", {}, SITE))?.html)
            .toContain("Shipping, duty and delivery times");
    });

    it("hands back a route it does not handle", async () => {
        const service = wire();
        expect(await service.render("/cart", {}, SITE)).toBeNull();
        expect(await service.render("/order/abc", {}, SITE)).toBeNull();
        expect(await service.render("/nonsense", {}, SITE)).toBeNull();
    });

    it("never renders an order page, whose URL is the only thing protecting an address", async () => {
        const service = wire();
        expect(await service.render("/order/9f1b0f4e-0000-4000-8000-000000000001", {}, SITE)).toBeNull();
    });

    it("fetches the shell once and serves the rest from cache", async () => {
        const service = wire();
        await service.render("/", {}, SITE);
        await service.render("/shipping", {}, SITE);
        await service.render("/sell", {}, SITE);
        expect(mockedAxios.get).toHaveBeenCalledTimes(1);
    });

    it("fetches again once the cache has expired", async () => {
        const service = wire();
        await service.render("/", {}, SITE);
        const now = jest.spyOn(Date, "now").mockReturnValue(Date.now() + SHELL_CACHE_MS + 1);
        await service.render("/", {}, SITE);
        now.mockRestore();
        expect(mockedAxios.get).toHaveBeenCalledTimes(2);
    });

    it("fetches again after the cache is cleared for a new build", async () => {
        const service = wire();
        await service.render("/", {}, SITE);
        service.clearCache();
        await service.render("/", {}, SITE);
        expect(mockedAxios.get).toHaveBeenCalledTimes(2);
    });

    it("refuses a shell with no markers rather than serving a page it did not fill", async () => {
        wire();
        mockedAxios.get.mockResolvedValue({ data: "<html><head><title>x</title></head></html>" } as any);
        await expect(new PrerenderService().render("/", {}, SITE)).rejects.toThrow(/seo markers/);
    });

    it("lets the fetch failure through, so the route can answer 502 and nginx can fall back", async () => {
        wire();
        mockedAxios.get.mockRejectedValue(new Error("connect ECONNREFUSED"));
        await expect(new PrerenderService().render("/", {}, SITE)).rejects.toThrow("connect ECONNREFUSED");
    });

    it("asks for index.html on the storefront host, which nginx serves from disk", async () => {
        const service = wire();
        await service.render("/", {}, SITE);
        expect(mockedAxios.get.mock.calls[0][0]).toBe(`${SITE}/index.html`);
    });
});
