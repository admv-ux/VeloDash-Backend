import {
    cleanText, money, toFeedItem, csvCell, buildCsv, buildXml, shortenTitle,
    MAX_TITLE, MAX_DESCRIPTION, FEED_COUNTRY, FEED_CURRENCY, FeedItem,
} from "../src/services/shop/product-feed-service";

/**
 * Merchant Center suspends an account for advertising a price it cannot
 * honour, and silently drops rows it cannot parse. Both failure modes are
 * invisible from our side, so the shape of every row is pinned here.
 */

const BASE = "https://shopvelodash.com";

const product = (over: any = {}): any => ({
    id: "11111111-2222-3333-4444-555555555555",
    name: "12-Piece Silicone Kitchen Utensil Set",
    description: "A set of utensils.",
    image: "https://cdn.example.com/a.jpg",
    images: ["https://cdn.example.com/a.jpg", "https://cdn.example.com/b.jpg"],
    retailPrice: 40.99,
    inStock: true,
    categoryName: "Kitchen",
    ...over,
});

describe("cleanText", () => {
    it("strips markup a scraped description carries", () => {
        expect(cleanText("<p>Hello <b>there</b></p>", 100)).toBe("Hello there");
    });

    it("collapses newlines and runs of spaces", () => {
        expect(cleanText("a\n\n  b\t\tc", 100)).toBe("a b c");
    });

    it("turns a non-breaking space into a real one", () => {
        expect(cleanText("a&nbsp;b", 100)).toBe("a b");
    });

    it("truncates to the limit", () => {
        expect(cleanText("x".repeat(500), 150)).toHaveLength(150);
    });

    it.each([null, undefined, ""])("returns empty for %p", (v) => {
        expect(cleanText(v as any, 100)).toBe("");
    });
});

describe("money", () => {
    it("always has two decimals and the currency", () => {
        expect(money(40.9)).toBe(`40.90 ${FEED_CURRENCY}`);
        expect(money(5)).toBe(`5.00 ${FEED_CURRENCY}`);
    });

    it("accepts the string a decimal column hands back", () => {
        expect(money("12.34")).toBe(`12.34 ${FEED_CURRENCY}`);
    });

    it.each([0, -1, null, undefined, NaN, "abc"])("refuses %p rather than advertising it", (v) => {
        expect(money(v as any)).toBe("");
    });
});

describe("toFeedItem", () => {
    it("builds a complete row", () => {
        const i = toFeedItem(product(), BASE)!;
        expect(i.price).toBe(`40.99 ${FEED_CURRENCY}`);
        expect(i.availability).toBe("in_stock");
        expect(i.productType).toBe("Kitchen");
        expect(i.link.startsWith(`${BASE}/product/`)).toBe(true);
    });

    it("links to the slugged URL the sitemap also advertises", () => {
        const i = toFeedItem(product(), BASE)!;
        expect(i.link).toContain("/12-piece-silicone-kitchen-utensil-set");
    });

    it("marks an out-of-stock product rather than hiding it", () => {
        expect(toFeedItem(product({ inStock: false }), BASE)!.availability).toBe("out_of_stock");
    });

    it("falls back to the title when there is no description", () => {
        const i = toFeedItem(product({ description: null }), BASE)!;
        expect(i.description).toBe(i.title);
    });

    it.each([
        ["no price", { retailPrice: 0 }],
        ["a negative price", { retailPrice: -5 }],
        ["no name", { name: "" }],
        ["no image at all", { image: null, images: [] }],
    ])("drops a product with %s", (_label, over) => {
        expect(toFeedItem(product(over), BASE)).toBeNull();
    });

    it("drops a product whose image is not a real URL", () => {
        expect(toFeedItem(product({ image: "/local/a.jpg", images: [] }), BASE)).toBeNull();
    });

    it("uses the first gallery image when the main one is missing", () => {
        const i = toFeedItem(product({ image: null }), BASE)!;
        expect(i.imageLink).toBe("https://cdn.example.com/a.jpg");
    });

    it("never repeats the main image in the extras", () => {
        const i = toFeedItem(product(), BASE)!;
        expect(i.additionalImages).not.toContain(i.imageLink);
    });

    it("caps the extras at Google's limit of ten", () => {
        const many = Array.from({ length: 30 }, (_, n) => `https://cdn.example.com/${n}.jpg`);
        const i = toFeedItem(product({ image: many[0], images: many }), BASE)!;
        expect(i.additionalImages).toHaveLength(10);
    });

    it("keeps the title within what Merchant Center accepts", () => {
        const i = toFeedItem(product({ name: "x".repeat(400) }), BASE)!;
        expect(i.title.length).toBeLessThanOrEqual(MAX_TITLE);
    });

    it("keeps the description within what Merchant Center accepts", () => {
        const i = toFeedItem(product({ description: "y".repeat(9000) }), BASE)!;
        expect(i.description.length).toBeLessThanOrEqual(MAX_DESCRIPTION);
    });
});

describe("the XML feed", () => {
    const items = [toFeedItem(product(), BASE)!];
    const xml = buildXml(items, "VeloDash Shop", BASE);

    it("is an RSS document in Google's namespace", () => {
        expect(xml).toContain('<rss version="2.0" xmlns:g="http://base.google.com/ns/1.0">');
    });

    it("carries the required attributes", () => {
        for (const tag of ["g:id", "g:title", "g:description", "g:link",
                           "g:image_link", "g:availability", "g:price", "g:condition"]) {
            expect(xml).toContain(`<${tag}>`);
        }
    });

    it("declares shipping as already included", () => {
        expect(xml).toContain(`<g:country>${FEED_COUNTRY}</g:country>`);
        expect(xml).toContain(`<g:price>0.00 ${FEED_CURRENCY}</g:price>`);
    });

    it("says these goods carry no barcode instead of inventing a brand", () => {
        expect(xml).toContain("<g:identifier_exists>no</g:identifier_exists>");
        expect(xml).not.toContain("<g:brand>");
    });

    it("says nothing about where the goods come from", () => {
        const lower = xml.toLowerCase();
        for (const leak of ["supplier", "zendrop", "wholesale", "landed", "multiplier", "shipsfrom"]) {
            expect(lower).not.toContain(leak);
        }
    });

    it("escapes a name that would otherwise break the document", () => {
        const nasty = toFeedItem(product({ name: 'Pots & Pans <"set">' }), BASE)!;
        const out = buildXml([nasty], "t", BASE);
        expect(out).toContain("&amp;");
        expect(out).not.toContain('<"set">');
    });

    it("emits one item per product", () => {
        const two = [toFeedItem(product(), BASE)!, toFeedItem(product({ id: "b" }), BASE)!];
        expect((buildXml(two, "t", BASE).match(/<item>/g) || [])).toHaveLength(2);
    });

    it("is still valid with nothing to sell", () => {
        const empty = buildXml([], "t", BASE);
        expect(empty).toContain("<channel>");
        expect(empty).not.toContain("<item>");
    });
});

describe("the CSV feed", () => {
    const items: FeedItem[] = [toFeedItem(product(), BASE)!];
    const csv = buildCsv(items);

    it("starts with a BOM so a spreadsheet reads UTF-8", () => {
        expect(csv.charCodeAt(0)).toBe(0xfeff);
    });

    it("has the header Merchant Center expects", () => {
        expect(csv).toContain("id,title,description,link,image_link");
    });

    it("uses CRLF line endings", () => {
        expect(csv).toContain("\r\n");
    });

    it("has one row per product plus the header", () => {
        expect(buildCsv(items).trimEnd().split("\r\n")).toHaveLength(2);
    });

    it("quotes a value containing a comma so columns do not shift", () => {
        const c = buildCsv([toFeedItem(product({ name: "Red, white and blue" }), BASE)!]);
        expect(c).toContain('"Red, white and blue"');
    });

    it("doubles an embedded quote", () => {
        expect(csvCell('say "hi"')).toBe('"say ""hi"""');
    });

    it("survives a description with a newline in it", () => {
        const c = buildCsv([toFeedItem(product({ description: "line one\nline two" }), BASE)!]);
        expect(c.trimEnd().split("\r\n")).toHaveLength(2);
    });
});

/**
 * 77 of the catalogue's titles are over Google's limit, and they are the ones
 * where the cut shows: compatibility lists for chargers and hair extensions.
 */
describe("shortenTitle", () => {
    it("leaves a short title exactly as it is", () => {
        expect(shortenTitle("12-Piece Silicone Utensil Set")).toBe("12-Piece Silicone Utensil Set");
    });

    it("never exceeds the limit", () => {
        const long = "65W AC Charger Fit for Lenovo IdeaPad " + "Flex 5-1470 ".repeat(30);
        expect(shortenTitle(long).length).toBeLessThanOrEqual(MAX_TITLE);
    });

    it("cuts at the supplier's own semicolon", () => {
        const head = "65W AC Charger for Lenovo IdeaPad 3 5 Flex 5 4 6 11 14 15 Flex-14 Flex-15";
        const title = `${head}; Lenovo Ideapad ${"1 2 3 4 5 6 7 8 9 ".repeat(8)}`;
        expect(title.length).toBeGreaterThan(MAX_TITLE);
        const out = shortenTitle(title);
        expect(out).toBe(head);
        expect(out).not.toContain(";");
    });

    it("cuts at a word when there is no clause break", () => {
        const title = "Human Braiding Hair for Boho Braids " + "Deep Wave Bundles ".repeat(12);
        const out = shortenTitle(title);
        expect(out.length).toBeLessThanOrEqual(MAX_TITLE);
        // The tail is a whole word, not half of one.
        expect(title.split(" ")).toContain(out.split(" ").pop());
    });

    it("ignores a separator too near the start to be the whole product", () => {
        const title = "A - " + "x".repeat(300);
        const out = shortenTitle(title);
        expect(out).not.toBe("A");
        expect(out.length).toBeLessThanOrEqual(MAX_TITLE);
    });

    it("strips markup and collapses space first", () => {
        expect(shortenTitle("<b>Hello</b>   there")).toBe("Hello there");
    });

    it.each([null, undefined, ""])("returns empty for %p", (v) => {
        expect(shortenTitle(v as any)).toBe("");
    });

    it("is what the feed row uses", () => {
        const long = "Charger " + "Model-1234 ".repeat(40);
        const item = toFeedItem(product({ name: long }), BASE);
        expect(item!.title.length).toBeLessThanOrEqual(MAX_TITLE);
        expect(item!.title.endsWith("Model-1234")).toBe(true);
    });
});
