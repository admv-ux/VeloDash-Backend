/**
 * What a product is, read from its own name.
 *
 * Every category on the storefront comes from Zendrop's taxonomy, and that
 * taxonomy has two faults we have to live with. It leaves `categories` empty
 * on a large minority of products, which left 94 live products unreachable by
 * any category filter and carrying no product_type in the Google feed. And it
 * sometimes files an item by the wrong branch entirely: a phone case and an
 * LED strip light were both sitting under Clothing Accessories.
 *
 * We cannot edit Zendrop's taxonomy, so the product's own name is the second
 * opinion. The rules below are deliberately literal: a short list of phrases
 * a shopper would recognise, mapped to a category we already carry. Nothing
 * is inferred, nothing is scored, and a product no rule recognises keeps
 * whatever Zendrop said, including nothing.
 *
 * Every id here is a real Zendrop category id that already exists in
 * shop_categories, so a product routed by a rule lands in a category the
 * storefront already lists and counts. Inventing a local id would collide
 * with Zendrop's the first time they used it.
 */

export interface CategoryRule {
    /** Zendrop category id. */
    id: number;
    /** The name as Zendrop spells it, so the stored row matches a sync. */
    name: string;
    /** Matched against the product name, case insensitive. */
    test: RegExp;
}

/**
 * Checked in order, first match wins, so the specific sits above the general.
 *
 * "Laptop Charger for Lenovo" matches both the charger rule and the laptop
 * rule; the charger rule is first because that is where the eleven chargers
 * Zendrop did categorise already sit, and a category filter is only useful if
 * like things land together.
 */
export const CATEGORY_RULES: CategoryRule[] = [
    // Hair you wear. The single largest cluster of uncategorised products.
    {
        id: 88,
        name: "Hairdressing & Cosmetology",
        test: /\b(hair extensions?|braiding hair|hair bundles?|hair toppers?|hair weave|wigs?|closure|frontal|crochet hair|micro.?link|tape in hair|clip in hair|i.?tip hair|halo hair|hair pieces?)\b/i,
    },
    // Hair you treat it with, plus the rest of personal grooming.
    {
        id: 4,
        name: "Personal Care",
        test: /\b(hair mask|hair dye|shampoo|conditioner|hair serum|hair oil|hair towel|hair wrap|hair turban|hair supplement|hair vitamins|hair growth|hair brush|detangler|hair ties?|hair cuff|hair clips?|hairpin|ponytail holders?|safety razor|razor blades?)\b/i,
    },
    // Power, cables and the things that hang off a device.
    {
        id: 6,
        name: "Electronics Accessories",
        // The case clause is written as "a phone word, then the word case"
        // because supplier titles list every model first: "For iPhone 7 8 11
        // 12 13 14 Plus XR XS Case".
        test: /\b(charger|charging station|ac adapter|power adapter|power cord|watch bands?|watch strap|apple watch|fitbit|screen protector|phone (mount|holder|stand)|airpods? ?(pro )?case|earbuds? case)\b|\b(iphone|samsung|galaxy|pixel|phone)\b[^.]{0,60}\bcases?\b/i,
    },
    // Lighting, which is where an LED strip belongs and not Clothing.
    {
        id: 14,
        name: "Lighting",
        test: /\b(led strip|strip lights?|light bulbs?|fairy lights?|floor lamp|desk lamp|night light)\b/i,
    },
    // The computer itself, and what sits on the desk with it.
    {
        id: 7,
        name: "Computers",
        test: /\b(laptop|chromebook|chrome os|macbook|thinkpad|ideapad|notebook pc|desktop pc|portable monitor|screen extender|monitor for laptop|keyboard|wireless mouse|computer mouse|docking station)\b/i,
    },
    {
        id: 55,
        name: "Video Game Console Accessories",
        test: /\b(gaming controller|game controller|controller grips?|joy.?con|nintendo switch|xbox controller|playstation controller)\b/i,
    },
    {
        id: 15,
        name: "Handbags, Wallets & Cases",
        test: /\b(tote bags?|handbags?|shoulder bags?|crossbody|clutch bags?|wallets?|purses?)\b/i,
    },
    {
        id: 23,
        name: "Shoes",
        test: /\b(shoes|sneakers|sandals|loafers|slippers|boots|flip.?flops)\b/i,
    },
    {
        id: 11,
        name: "Kitchen & Dining",
        test: /\b(knife set|steak knife|meat cleaver|butcher knife|cutlery|tumblers?|drink cups?|water bottles?|cookware|frying pan|saucepan)\b/i,
    },
    {
        id: 48,
        name: "Pet Supplies",
        // "18K Gold Dog Chain Collar" puts a word between the animal and the
        // thing, so the two are matched with a short gap allowed.
        test: /\b(dog|puppy|cat|kitten|pet)\b[^.]{0,24}\b(collars?|leash|harness|litter|bowls?|beds?|carriers?)\b/i,
    },
    {
        id: 17,
        name: "Baby Toys & Activity Equipment",
        test: /\b(teether|teething|baby rattle|rattle toy|activity gym)\b/i,
    },
    {
        id: 25,
        name: "Clothing Accessories",
        test: /\b(winter hats?|beanie|scarf|gloves|mittens|belts?|neckties?)\b/i,
    },
    {
        id: 16,
        name: "Clothing",
        test: /\b(polo shirt|knitwear|knit polo|cardigan|sweatshirt|hoodie|swimsuit|kimono|jacket|coat|dress|leggings|pant suits?|bodysuit|t.?shirts?)\b/i,
    },
    {
        id: 3,
        name: "Vehicle Parts & Accessories",
        test: /\b(car charger|car mount|dash ?cam|seat covers?|steering wheel cover|windshield)\b/i,
    },
];

/**
 * Categories whose assignment we are willing to overrule.
 *
 * A rule never argues with a category Zendrop chose deliberately. These two
 * are the exception because they are where Zendrop's miscellaneous items land:
 * an iPhone case, an LED strip light, a wireless mouse and a laptop were all
 * filed under Clothing Accessories, which is both wrong for the shopper and a
 * wrong product_type in the Google feed. So a rule may move a product OUT of
 * these, and out of nothing else.
 */
export const OVERRIDABLE_CATEGORY_IDS = new Set<number>([25, 63]);

/** Categories a rule is allowed to move a product INTO from the set above. */
const OVERRIDE_TARGETS = new Set<number>([6, 7, 14, 55, 11, 48, 3, 88, 23]);

/** The first rule the name matches, or null. */
export function ruleFor(name: string | null | undefined): CategoryRule | null {
    const text = String(name || "");
    if (!text) return null;
    for (const rule of CATEGORY_RULES) {
        if (rule.test.test(text)) return rule;
    }
    return null;
}

/**
 * The category a product should carry.
 *
 * `current` is what Zendrop said this pass, which is null when it said
 * nothing. The answer is null when nothing should change.
 */
export function categoryFor(
    name: string | null | undefined,
    current: { id: number | null; name: string | null },
): { id: number; name: string } | null {
    const rule = ruleFor(name);
    if (!rule) return null;

    // Nothing to argue with: the rule fills the gap.
    if (!current.id) return { id: rule.id, name: rule.name };

    // Already where the rule wants it.
    if (current.id === rule.id) return null;

    // A deliberate Zendrop category stands.
    if (!OVERRIDABLE_CATEGORY_IDS.has(current.id)) return null;
    if (!OVERRIDE_TARGETS.has(rule.id)) return null;

    return { id: rule.id, name: rule.name };
}
