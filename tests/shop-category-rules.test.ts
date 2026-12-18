import {
    CATEGORY_RULES,
    OVERRIDABLE_CATEGORY_IDS,
    categoryFor,
    ruleFor,
} from "../src/config/shop-category-rules";
import { NAME_FIXES, cleanProductName } from "../src/config/shop-product-name";

/**
 * The rules that decide where a product with no category of its own lands,
 * and the much narrower rules that let a product's name overrule the one
 * Zendrop gave it. The second kind can move a thousand products if it is
 * written loosely, so the boundaries are pinned here.
 */

const none = { id: null, name: null };

describe("ruleFor", () => {
    it("recognises hair the shopper wears", () => {
        expect(ruleFor("Full Shine 22 Inch Sew in Hair Extensions Real Human Hair")?.name)
            .toBe("Hairdressing & Cosmetology");
        expect(ruleFor("26 Inch Pre Stretched Braiding Hair 2 Packs")?.name)
            .toBe("Hairdressing & Cosmetology");
        expect(ruleFor("HAIRCUBE 16 inch Hair Toppers for Women Real Human Hair")?.name)
            .toBe("Hairdressing & Cosmetology");
    });

    it("recognises hair the shopper treats it with", () => {
        expect(ruleFor("Frizzia COLLAGEN Hair Mask for damaged hair")?.name).toBe("Personal Care");
        expect(ruleFor("Dexe Hair Dye Shampoo 14.1 Fl Oz Gray Hair Coverage")?.name).toBe("Personal Care");
        expect(ruleFor("Metal Hair Ties Ponytail Holders Hair Cuff Gold")?.name).toBe("Personal Care");
    });

    it("puts a charger with the other chargers, not with the laptop", () => {
        expect(ruleFor("Laptop Charger for Lenovo IdeaPad 1 AC Adapter")?.name)
            .toBe("Electronics Accessories");
        expect(ruleFor("65W Charger for Acer Aspire 1 3 5")?.name).toBe("Electronics Accessories");
    });

    it("still files the computer itself under Computers", () => {
        expect(ruleFor("HP 15 inch Laptop 2024 School Laptop Windows 11")?.name).toBe("Computers");
        expect(ruleFor("Lenovo Chromebook C330 2-in-1 Convertible Laptop")?.name).toBe("Computers");
        expect(ruleFor("Cevaton Laptop Screen Extender - 15.6\" FHD Portable Monitor")?.name).toBe("Computers");
    });

    it("recognises the items the audit found under the wrong heading", () => {
        expect(ruleFor("For iPhone 7 8 11 12 13 14 Plus XR XS Case")?.name).toBe("Electronics Accessories");
        expect(ruleFor("5m LED Strip Lights RGB Colour Changing")?.name).toBe("Lighting");
        expect(ruleFor("2.4G Wireless Mouse Silent Click")?.name).toBe("Computers");
        expect(ruleFor("Nintendo Switch Controller Grips 2 Pack")?.name)
            .toBe("Video Game Console Accessories");
    });

    it("recognises shoes, knives, collars, teethers and winter hats", () => {
        expect(ruleFor("FEETCITY Toddler Shoes Boys Girls Barefoot Sneakers")?.name).toBe("Shoes");
        expect(ruleFor("TIJERAS Meat Cleaver Knife Set 2PCS")?.name).toBe("Kitchen & Dining");
        expect(ruleFor("18K Gold Dog Chain Collar Walking Metal Chain Collar")?.name).toBe("Pet Supplies");
        expect(ruleFor("BIGSPINACH Babys First Christmas Teether Christmas Tree")?.name)
            .toBe("Baby Toys & Activity Equipment");
        expect(ruleFor("Sarfel Kids Winter Hats Boys Winter Hat")?.name).toBe("Clothing Accessories");
    });

    it("recognises clothing by the garment, not by the word clothing", () => {
        expect(ruleFor("Men's Paul Knit Polo Shirt (One Piece)")?.name).toBe("Clothing");
        expect(ruleFor("Relaxed Knit Cardigan (One Piece)")?.name).toBe("Clothing");
        expect(ruleFor("Plus Size Women's One Piece Swimsuit with Skirt")?.name).toBe("Clothing");
    });

    it("says nothing about a product it does not recognise", () => {
        expect(ruleFor("Nuogo 12 Pieces Aluminum Drink Cup Copper Water Tumblers")).not.toBeNull();
        expect(ruleFor("Exfoliating Whitening Skin")).toBeNull();
        expect(ruleFor("PTZ Projector 4K HD Bedroom And Household")).toBeNull();
        expect(ruleFor("")).toBeNull();
        expect(ruleFor(null)).toBeNull();
        expect(ruleFor(undefined)).toBeNull();
    });

    it("matches on a whole word, so a longer word does not trigger it", () => {
        // "cases" in "staircases", "boots" in "bootstrap".
        expect(ruleFor("Spiral Staircases Handrail Kit")).toBeNull();
        expect(ruleFor("Bootstrap Web Design Handbook")).toBeNull();
    });

    it("maps every rule to a distinct, positive Zendrop category id", () => {
        const ids = CATEGORY_RULES.map(r => r.id);
        expect(ids.every(id => Number.isInteger(id) && id > 0)).toBe(true);
        expect(new Set(ids).size).toBe(ids.length);
    });

    it("gives every rule a case-insensitive pattern", () => {
        expect(CATEGORY_RULES.every(r => r.test.flags.includes("i"))).toBe(true);
    });

    it("does not carry the global flag, which would make matching stateful", () => {
        // A /g regex keeps lastIndex between calls, so the same name would
        // match and then not match.
        expect(CATEGORY_RULES.every(r => !r.test.flags.includes("g"))).toBe(true);
    });
});

describe("categoryFor", () => {
    it("fills a category when Zendrop gave none", () => {
        expect(categoryFor("Halo Hair Extensions Real Human Hair", none))
            .toEqual({ id: 88, name: "Hairdressing & Cosmetology" });
    });

    it("changes nothing when the product is already where the rule wants it", () => {
        expect(categoryFor("Halo Hair Extensions", { id: 88, name: "Hairdressing & Cosmetology" }))
            .toBeNull();
    });

    it("leaves a deliberate Zendrop category alone", () => {
        // Zendrop filed this smartwatch band under Computers. A rule disagrees,
        // but Computers is a real choice, so it stands.
        expect(categoryFor("Stainless Steel Band for Apple iWatch 38/42mm", { id: 7, name: "Computers" }))
            .toBeNull();
    });

    it("moves electronics out of Clothing Accessories", () => {
        expect(categoryFor("For iPhone 7 8 11 12 13 14 Plus XR XS Case", { id: 25, name: "Clothing Accessories" }))
            .toEqual({ id: 6, name: "Electronics Accessories" });
        expect(categoryFor("5m LED Strip Lights", { id: 25, name: "Clothing Accessories" }))
            .toEqual({ id: 14, name: "Lighting" });
    });

    it("moves electronics out of Handbag & Wallet Accessories", () => {
        expect(categoryFor("Laptop Charger for Lenovo AC Adapter", { id: 63, name: "Handbag & Wallet Accessories" }))
            .toEqual({ id: 6, name: "Electronics Accessories" });
    });

    it("will not move a garment out of Clothing Accessories", () => {
        // Clothing is not an override target: a scarf Zendrop put under
        // Clothing Accessories is not obviously misfiled, so it stays.
        expect(categoryFor("Men's Paul Knit Polo Shirt", { id: 25, name: "Clothing Accessories" }))
            .toBeNull();
        expect(categoryFor("Winter Hats Boys", { id: 25, name: "Clothing Accessories" })).toBeNull();
    });

    it("overrules only the two categories named as overridable", () => {
        expect([...OVERRIDABLE_CATEGORY_IDS].sort()).toEqual([25, 63]);
    });

    it("says nothing for a product no rule recognises, whatever it is filed as", () => {
        expect(categoryFor("PTZ Projector 4K HD", none)).toBeNull();
        expect(categoryFor("PTZ Projector 4K HD", { id: 25, name: "Clothing Accessories" })).toBeNull();
    });
});

describe("cleanProductName", () => {
    it("fixes the run-together title the audit named", () => {
        expect(cleanProductName(
            "HYPOAI Bounce HouseInflatable Bounce Castle with Blower for Kids 3-12Outdoor/Indoor",
        )).toBe("HYPOAI Bounce House Inflatable Bounce Castle with Blower for Kids 3-12 Outdoor/Indoor");
    });

    it("splits a digit from the capitalised word stuck to it", () => {
        expect(cleanProductName("22Inch Ombre Pre stretched Braiding Hair")).toBe("22 Inch Ombre Pre stretched Braiding Hair");
        expect(cleanProductName("Hair Bundles 20 22 24Inch")).toBe("Hair Bundles 20 22 24 Inch");
    });

    it("leaves brand names that run capitals together exactly as they are", () => {
        for (const name of [
            "SoundPEATS Air3 Deluxe Wireless Earbuds",
            "MagSafe Leather Card Holder for iPhone 13 Series",
            "Hush & Hush DeeplyRooted Hair Supplement",
            "GONEO USB C Charging Station",
            "Goton for Apple Watch Band Ultra 2",
            "WiFi Smart Plug 4 Pack",
        ]) {
            expect(cleanProductName(name)).toBe(name);
        }
    });

    it("leaves a unit or a model suffix against a digit alone", () => {
        for (const name of [
            "ZEUS 16\" 2.5K 144Hz Portable Touchscreen Monitor",
            "1080P Full HD Dash Cam",
            "18K Gold Dog Chain Collar",
            "TIJERAS Meat Cleaver Knife Set 2PCS",
            "GONEO 87W 5 Port Fast USB Charger Block 5ft Cable",
        ]) {
            expect(cleanProductName(name)).toBe(name);
        }
    });

    it("collapses runs of whitespace and trims", () => {
        expect(cleanProductName("  Comfy   Teddy  Puffer Fleece Jacket  ")).toBe("Comfy Teddy Puffer Fleece Jacket");
    });

    it("survives an empty or missing name", () => {
        expect(cleanProductName("")).toBe("");
        expect(cleanProductName(null)).toBe("");
        expect(cleanProductName(undefined)).toBe("");
    });

    it("is stable: cleaning an already clean name changes nothing", () => {
        const once = cleanProductName("Bounce HouseInflatable Castle 3-12Outdoor");
        expect(cleanProductName(once)).toBe(once);
    });

    it("keeps the literal fix list literal", () => {
        for (const [from, to] of NAME_FIXES) {
            expect(from).not.toBe(to);
            expect(to.replace(/ /g, "")).toBe(from.replace(/ /g, ""));
        }
    });
});

/**
 * A second pass over the live catalogue, after the first one left three
 * products with no category and a wig under Clothing Accessories. Each case
 * here is a real product name from the shop.
 */
describe("the cases the first pass missed", () => {
    it("recognises a laptop that never says laptop", () => {
        expect(ruleFor('Lenovo IdeaPad 11.6"" HD Intel N4020 4GB RAM 32GB eMMC Webcam BT Chrome OS Black')?.name)
            .toBe("Computers");
    });

    it("recognises a watch band that says compatible rather than for", () => {
        expect(ruleFor("JR.DM Beaded Bracelet Women Compatible with Apple Watch 38mm 40mm 41mm")?.name)
            .toBe("Electronics Accessories");
    });

    it("recognises a bag", () => {
        expect(ruleFor("Cowhide tote bag fashionable high-end large capacity ladies bag")?.name)
            .toBe("Handbags, Wallets & Cases");
        expect(ruleFor("Meg Shoulder Bag")?.name).toBe("Handbags, Wallets & Cases");
    });

    it("recognises an earbud case however the supplier punctuated it", () => {
        for (const name of [
            "Funky Airpod Case- Nopal",
            "Airpod Pro Case F2- Letter C",
            // No space before the number, so there is no word boundary after
            // "Case" for a pattern to anchor on.
            "Airpod Case2- Letter E",
            "AirPods Pro Silicone Cover",
        ]) {
            expect(ruleFor(name)?.name).toBe("Electronics Accessories");
        }
    });

    it("moves a wig out of Clothing Accessories", () => {
        expect(categoryFor("Adjustable Synthetic Hair Curtain Wig for Women", { id: 25, name: "Clothing Accessories" }))
            .toEqual({ id: 88, name: "Hairdressing & Cosmetology" });
    });

    it("still leaves sunglasses and tops where Zendrop put them", () => {
        for (const name of [
            "Y2K Trendy UV-Proof Street Style Sunglasses for Women",
            "Ruffle Sleeve Top -Yellow",
            "Thick Canvas Multi-Pocket Apron for Outdoor Work",
            "4 Pack Women Sexy Lace Underwear Lingerie Panties",
        ]) {
            expect(categoryFor(name, { id: 25, name: "Clothing Accessories" })).toBeNull();
        }
    });
});
