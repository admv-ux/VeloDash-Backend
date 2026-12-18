import {
    IMAGE_PROXY_BASE,
    IMAGE_UPSTREAMS,
    shopImageUrl,
    shopImageUrls,
} from "../src/config/shop-image-proxy";
import { toFeedItem } from "../src/services/shop/product-feed-service";

/**
 * The storefront says nothing about who fulfils an order, and an image URL
 * must not say it either. These tests exist to stop a supplier's hostname
 * reappearing in a page, a feed or a link preview.
 */

const SITE = "https://shopvelodash.com";
const SUPPLIER = "https://file.zendrop.com";

describe("shopImageUrl", () => {
    it("rewrites a supplier image onto the shop's own host", () => {
        expect(shopImageUrl(`${SUPPLIER}/products/bf/b0/aaa_import.webp`))
            .toBe(`${SITE}/i/a/products/bf/b0/aaa_import.webp`);
    });

    it("leaves no trace of the supplier in the result", () => {
        const out = shopImageUrl(`${SUPPLIER}/products/bf/b0/aaa_import.webp`) || "";
        for (const host of Object.values(IMAGE_UPSTREAMS)) {
            expect(out).not.toContain(host);
            expect(out).not.toContain(host.split(".")[1]);
        }
    });

    it("keeps the path exactly, so the picture still resolves", () => {
        const path = "/products/df/f3/8b9a19754716bc0f9e9aa8ba2e24_import.webp";
        expect(shopImageUrl(`${SUPPLIER}${path}`)).toBe(`${SITE}${IMAGE_PROXY_BASE}/a${path}`);
    });

    it("carries a query string through", () => {
        expect(shopImageUrl(`${SUPPLIER}/a.webp?w=600&h=600`))
            .toBe(`${SITE}/i/a/a.webp?w=600&h=600`);
    });

    it("ignores the case of the hostname", () => {
        expect(shopImageUrl("https://FILE.ZENDROP.COM/a.webp")).toBe(`${SITE}/i/a/a.webp`);
    });

    it("treats http the same as https", () => {
        expect(shopImageUrl("http://file.zendrop.com/a.webp")).toBe(`${SITE}/i/a/a.webp`);
    });

    it("leaves our own assets alone", () => {
        expect(shopImageUrl(`${SITE}/velo-wordmark.png`)).toBe(`${SITE}/velo-wordmark.png`);
        expect(shopImageUrl("/velo-mark.png")).toBe("/velo-mark.png");
        expect(shopImageUrl("velo-mark.png")).toBe("velo-mark.png");
    });

    it("leaves a host it does not proxy alone rather than break the picture", () => {
        expect(shopImageUrl("https://cdn.shopify.com/a.jpg")).toBe("https://cdn.shopify.com/a.jpg");
    });

    it("returns nothing for nothing", () => {
        expect(shopImageUrl(null)).toBeNull();
        expect(shopImageUrl(undefined)).toBeNull();
        expect(shopImageUrl("")).toBeNull();
        expect(shopImageUrl("   ")).toBeNull();
    });

    it("leaves a malformed URL alone", () => {
        expect(shopImageUrl("https://")).toBe("https://");
    });

    it("normalises a dot segment away instead of passing it on", () => {
        // The upstream host is fixed by the key, so there is nothing to walk
        // out of; this just keeps the path nginx matches a real one.
        expect(shopImageUrl(`${SUPPLIER}/products/../../secret.webp`))
            .toBe(`${SITE}/i/a/secret.webp`);
        expect(shopImageUrl(`${SUPPLIER}/a/b/../c.webp`)).toBe(`${SITE}/i/a/a/c.webp`);
    });

    it("is stable: proxying an already proxied URL changes nothing", () => {
        const once = shopImageUrl(`${SUPPLIER}/a.webp`) as string;
        expect(shopImageUrl(once)).toBe(once);
    });

    it("maps every key to a real hostname, and every key is short and opaque", () => {
        for (const [key, host] of Object.entries(IMAGE_UPSTREAMS)) {
            expect(key).toMatch(/^[a-z0-9]{1,4}$/);
            expect(host).toMatch(/^[a-z0-9.-]+\.[a-z]{2,}$/);
            // The key must not be an abbreviation of the host, or the URL
            // would hint at it.
            expect(host.startsWith(key)).toBe(false);
        }
    });
});

describe("shopImageUrls", () => {
    it("rewrites a gallery", () => {
        expect(shopImageUrls([`${SUPPLIER}/a.webp`, `${SUPPLIER}/b.webp`]))
            .toEqual([`${SITE}/i/a/a.webp`, `${SITE}/i/a/b.webp`]);
    });

    it("drops the empties and survives anything that is not a list", () => {
        expect(shopImageUrls([`${SUPPLIER}/a.webp`, "", null, 7, undefined]))
            .toEqual([`${SITE}/i/a/a.webp`]);
        expect(shopImageUrls(null)).toEqual([]);
        expect(shopImageUrls("not a list")).toEqual([]);
    });
});

describe("the Google feed", () => {
    const product = (over: any = {}): any => ({
        id: "9f1b0f4e-0000-4000-8000-000000000001",
        name: "Silicone Utensil Set",
        description: "Six pieces.",
        retailPrice: 40.99,
        image: `${SUPPLIER}/main.webp`,
        images: [`${SUPPLIER}/main.webp`, `${SUPPLIER}/alt1.webp`, `${SUPPLIER}/alt2.webp`],
        inStock: true,
        categoryName: "Kitchen & Dining",
        ...over,
    });

    it("sends Google the shop's URL for the main image", () => {
        expect(toFeedItem(product(), SITE)?.imageLink).toBe(`${SITE}/i/a/main.webp`);
    });

    it("sends Google the shop's URL for the extra images too", () => {
        expect(toFeedItem(product(), SITE)?.additionalImages)
            .toEqual([`${SITE}/i/a/alt1.webp`, `${SITE}/i/a/alt2.webp`]);
    });

    it("names no supplier anywhere in the row", () => {
        const row = JSON.stringify(toFeedItem(product(), SITE));
        for (const host of Object.values(IMAGE_UPSTREAMS)) {
            expect(row).not.toContain(host);
        }
    });

    it("still drops a product with no image at all", () => {
        expect(toFeedItem(product({ image: null, images: [] }), SITE)).toBeNull();
    });
});
