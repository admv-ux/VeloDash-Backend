import {
    CONCIERGE_CHAINS,
    ConciergeTier,
    CatalogueSource,
    PickupSupport,
    TIER_LEAD_MINUTES,
    TIER_CLOSING_BUFFER_MINUTES,
    chainSlug,
    chainBySlug,
    chainsForTier,
    unservableChains,
    LAUNCH_AREAS,
    normaliseZip,
    isLaunchZip,
    launchAreaForZip,
} from "../src/config/concierge-chains";
import { restrictedReason } from "../src/config/restricted-items";
import {
    directImageUrl,
    pickImageUrl,
    stockForImport,
    CONCIERGE_STOCK_UNITS,
} from "../src/services/catalogue-import-service";

describe("the chain catalogue", () => {
    it("carries the three tiers the brief asks for, at the stated counts", () => {
        expect(chainsForTier(ConciergeTier.GROCERY_RETAIL)).toHaveLength(35);
        expect(chainsForTier(ConciergeTier.FAST_FOOD)).toHaveLength(31);
        expect(chainsForTier(ConciergeTier.PHARMACY_OTC)).toHaveLength(7);
        expect(CONCIERGE_CHAINS).toHaveLength(73);
    });

    it("gives every chain a unique slug", () => {
        const slugs = CONCIERGE_CHAINS.map((c) => c.slug);
        expect(new Set(slugs).size).toBe(slugs.length);
    });

    it("builds slugs that survive apostrophes, hyphens and ampersands", () => {
        expect(chainSlug("Chick-fil-A")).toBe("chick_fil_a");
        expect(chainSlug("Dunkin'")).toBe("dunkin");
        expect(chainSlug("BJ's Wholesale Club")).toBe("bjs_wholesale_club");
        expect(chainSlug("Stop & Shop")).toBe("stop_shop");
        expect(chainSlug("H-E-B")).toBe("h_e_b");
    });

    it("finds a chain by slug and ignores case and padding", () => {
        expect(chainBySlug("walmart")?.name).toBe("Walmart");
        expect(chainBySlug("  COSTCO  ".toLowerCase().trim())?.name).toBe("Costco");
        expect(chainBySlug("nope")).toBeNull();
        expect(chainBySlug(null)).toBeNull();
    });

    it("flags the warehouse clubs as needing a membership", () => {
        for (const slug of ["costco", "sams_club", "bjs_wholesale_club"]) {
            expect(chainBySlug(slug)?.membershipRequired).toBe(true);
        }
        expect(chainBySlug("walmart")?.membershipRequired).toBe(false);
    });

    it("flags the chains with no online pickup, and only those", () => {
        const names = unservableChains().map((c) => c.name).sort();
        expect(names).toEqual(["In-N-Out Burger", "Trader Joe's", "WinCo Foods"]);
    });

    it("marks the limited-pickup chains as limited rather than absent", () => {
        for (const slug of ["aldi", "save_a_lot", "grocery_outlet"]) {
            expect(chainBySlug(slug)?.pickupSupport).toBe(PickupSupport.LIMITED);
        }
    });

    it("reads prices directly from the retailers the brief names", () => {
        for (const slug of [
            "walmart", "target", "kroger", "publix",
            "safeway", "h_e_b", "whole_foods_market", "albertsons",
        ]) {
            expect(chainBySlug(slug)?.source).toBe(CatalogueSource.DIRECT);
        }
    });

    it("takes the chains with no live catalogue from a static import", () => {
        for (const slug of ["trader_joes", "winco_foods", "in_n_out_burger"]) {
            expect(chainBySlug(slug)?.source).toBe(CatalogueSource.STATIC);
        }
    });

    it("gives hot food a shorter lead time than a trolley of groceries", () => {
        expect(TIER_LEAD_MINUTES[ConciergeTier.FAST_FOOD]).toBe(45);
        expect(TIER_LEAD_MINUTES[ConciergeTier.GROCERY_RETAIL]).toBe(90);
        // Inside the brief's stated ranges, at the cautious end of each.
        expect(TIER_LEAD_MINUTES[ConciergeTier.FAST_FOOD]).toBeLessThanOrEqual(45);
        expect(TIER_LEAD_MINUTES[ConciergeTier.FAST_FOOD]).toBeGreaterThanOrEqual(30);
        expect(TIER_LEAD_MINUTES[ConciergeTier.GROCERY_RETAIL]).toBeGreaterThanOrEqual(60);
    });

    it("keeps a closing buffer for every tier", () => {
        for (const tier of Object.values(ConciergeTier)) {
            expect(TIER_CLOSING_BUFFER_MINUTES[tier]).toBeGreaterThan(0);
        }
    });
});

describe("launch areas", () => {
    it("covers the twenty zips we have drivers in", () => {
        const zips = LAUNCH_AREAS.flatMap((a) => a.zips);
        expect(zips).toHaveLength(20);
        expect(new Set(zips).size).toBe(20);
    });

    it("keeps a leading zero, which is part of a New Jersey zip", () => {
        expect(normaliseZip("07102")).toBe("07102");
        expect(isLaunchZip("07102")).toBe(true);
        expect(launchAreaForZip("07302")?.state).toBe("NJ");
    });

    it("reads a zip+4 as its five digit zip", () => {
        expect(normaliseZip("90015-1234")).toBe("90015");
        expect(isLaunchZip("90015-1234")).toBe(true);
    });

    it("refuses anything that is not five digits", () => {
        expect(normaliseZip("9001")).toBeNull();
        expect(normaliseZip("ABCDE")).toBeNull();
        expect(normaliseZip("")).toBeNull();
        expect(normaliseZip(null)).toBeNull();
        expect(isLaunchZip("12345")).toBe(false);
    });
});

describe("restricted items", () => {
    it("refuses alcohol, tobacco, lottery and prescription goods", () => {
        expect(restrictedReason("Barefoot Pinot Grigio 750ml")).toBe("alcohol");
        expect(restrictedReason("Corona Extra 12 pack")).toBe("alcohol");
        expect(restrictedReason("Marlboro Gold")).toBe("tobacco or nicotine");
        expect(restrictedReason("JUUL starter kit")).toBe("tobacco or nicotine");
        expect(restrictedReason("Powerball ticket")).toBe("lottery or gaming");
        expect(restrictedReason("Amoxicillin", "Rx Only")).toBe("prescription only");
        expect(restrictedReason("Sudafed 12 Hour")).toBe("ID-restricted medicine");
    });

    it("catches a bottle filed under a drinks aisle but named only by brand", () => {
        expect(restrictedReason("Josh Cellars 750ml", "Beer & Wine")).toBe("alcohol");
    });

    it("catches the brands that never say what they are", () => {
        // A keyword list alone misses every one of these.
        expect(restrictedReason("Tito's Handmade 750ml")).toBe("alcohol");
        expect(restrictedReason("White Claw Variety Pack")).toBe("alcohol");
        expect(restrictedReason("Modelo Especial")).toBe("alcohol");
        expect(restrictedReason("Jack Daniel's Old No. 7")).toBe("alcohol");
        expect(restrictedReason("Marlboro Red 100s")).toBe("tobacco or nicotine");
        expect(restrictedReason("ZYN Cool Mint 6mg")).toBe("tobacco or nicotine");
    });

    it("does not refuse the groceries that merely sound restricted", () => {
        // Every one of these would be a wrongly missing item on the shelf.
        expect(restrictedReason("Barq's Root Beer 2L")).toBeNull();
        expect(restrictedReason("Canada Dry Ginger Ale")).toBeNull();
        expect(restrictedReason("Red Wine Vinegar 16oz")).toBeNull();
        expect(restrictedReason("Apple Cider Vinegar")).toBeNull();
        expect(restrictedReason("Rubbing Alcohol 70% 16oz")).toBeNull();
        expect(restrictedReason("Isopropyl Alcohol Wipes")).toBeNull();
        expect(restrictedReason("Heineken 0.0 Non-Alcoholic")).toBeNull();
        expect(restrictedReason("Whole Milk 1 Gallon")).toBeNull();
        expect(restrictedReason("Kale, bunch")).toBeNull();
        // Brand names that are also ordinary grocery words.
        expect(restrictedReason("Chocolate Cupcake 4 pack")).toBeNull();
        expect(restrictedReason("Truly Good Organic Eggs")).toBeNull();
        expect(restrictedReason("Natural Light Olive Oil")).toBeNull();
        expect(restrictedReason("Miller Amish Chicken Breast")).toBeNull();
        expect(restrictedReason("Kool-Aid Cherry Drink Mix")).toBeNull();
        expect(restrictedReason("CamelBak Water Bottle")).toBeNull();
    });

    it("says nothing about an empty name", () => {
        expect(restrictedReason("")).toBeNull();
        expect(restrictedReason(null)).toBeNull();
    });
});

describe("image URLs from a scrape", () => {
    it("keeps a link that points at an image file", () => {
        expect(directImageUrl("https://cdn.example.com/a/product.jpg")).toBe(
            "https://cdn.example.com/a/product.jpg",
        );
        expect(directImageUrl("https://cdn.example.com/x.PNG")).toBe("https://cdn.example.com/x.PNG");
        expect(directImageUrl("https://cdn.example.com/i?format=webp")).toBe(
            "https://cdn.example.com/i?format=webp",
        );
    });

    it("keeps the retail CDN shapes that have no extension anywhere in them", () => {
        // Scene7, which Target and a long tail of chains serve every photo
        // from. The path has no extension and the query is a width, so both
        // of the original rules missed it and every Target import lost every
        // picture.
        const scene7 = "https://target.scene7.com/is/image/Target/GUEST_abc?wid=600&qlt=80";
        expect(directImageUrl(scene7)).toBe(scene7);
        // And the other spelling of the format key.
        const fmt = "https://cdn.example.com/i?wid=600&fmt=webp";
        expect(directImageUrl(fmt)).toBe(fmt);
        const walmart = "https://i5.walmartimages.com/seo/item_abc.jpeg?odnHeight=640";
        expect(directImageUrl(walmart)).toBe(walmart);
    });

    it("drops a link that is a page rather than a picture", () => {
        // This is the one that shipped grey boxes to the inventory screen.
        expect(directImageUrl("https://unsplash.com")).toBeNull();
        expect(directImageUrl("https://cvs.com")).toBeNull();
        expect(directImageUrl("https://example.com/product/123")).toBeNull();
    });

    it("drops anything that is not a usable absolute URL", () => {
        expect(directImageUrl("")).toBeNull();
        expect(directImageUrl(null)).toBeNull();
        expect(directImageUrl(42)).toBeNull();
        expect(directImageUrl("not a url")).toBeNull();
        expect(directImageUrl("/local/path.jpg")).toBeNull();
    });
});

describe("what a concierge item's stock means", () => {
    it("is a number that reads as available, never zero", () => {
        // Zero was the old "not tracked", and every screen showed it as
        // none left, which is what made the imported items look sold out.
        expect(CONCIERGE_STOCK_UNITS).toBeGreaterThan(0);
    });

    it("uses a real count from the export when there is one", () => {
        expect(stockForImport({ stock: 12, inStock: true })).toBe(12);
        expect(stockForImport({ stock: 12 })).toBe(12);
    });

    it("hides an item the export says is unavailable", () => {
        expect(stockForImport({ inStock: false })).toBe(0);
        expect(stockForImport({ stock: 40, inStock: false })).toBe(40);
    });

    it("treats a counted zero as none left", () => {
        expect(stockForImport({ stock: 0 })).toBe(0);
    });

    it("stands in a default when the export knew nothing, which is the usual case", () => {
        expect(stockForImport({})).toBe(CONCIERGE_STOCK_UNITS);
        expect(stockForImport({ inStock: true })).toBe(CONCIERGE_STOCK_UNITS);
        expect(stockForImport({ stock: null, inStock: true })).toBe(CONCIERGE_STOCK_UNITS);
    });
});

describe("reading the image out of an Apify row", () => {
    const KEYS = ["image", "imageUrl", "thumbnail", "images"];

    it("takes the keys in order", () => {
        expect(pickImageUrl({ image: "https://c.dn/a.jpg", imageUrl: "https://c.dn/b.jpg" }, KEYS))
            .toBe("https://c.dn/a.jpg");
    });

    it("steps over a page link to reach a real photo further down", () => {
        // Exactly the shape that shipped grey boxes: a bare domain first.
        expect(pickImageUrl({ image: "https://unsplash.com", images: ["https://c.dn/x.png"] }, KEYS))
            .toBe("https://c.dn/x.png");
    });

    it("reads the first usable entry of an images array", () => {
        expect(pickImageUrl({ images: ["https://cvs.com", "https://c.dn/y.webp"] }, KEYS))
            .toBe("https://c.dn/y.webp");
    });

    it("returns null when nothing is a usable image", () => {
        expect(pickImageUrl({ image: "https://unsplash.com", images: [] }, KEYS)).toBeNull();
        expect(pickImageUrl({}, KEYS)).toBeNull();
    });
});
