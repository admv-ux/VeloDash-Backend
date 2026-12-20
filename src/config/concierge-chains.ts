/**
 * The chains we buy from on a customer's behalf, and the facts about each one
 * that change how an order is handled.
 *
 * None of these are partners. We hold an ordinary shopper account with each,
 * place the order on their own site, and send a driver once the store says it
 * is packed. That is why a chain's traits matter operationally: whether it
 * can be ordered from online at all, whether the account needs a paid
 * membership, and where its prices can be read from.
 *
 * Kept as data, not rows, because this is the list the platform is built to
 * serve, not something an operator edits mid-shift. A store record points at
 * one of these by slug.
 */

/** Which of the three shelves a chain sits on. Drives lead time and queue filters. */
export enum ConciergeTier {
    GROCERY_RETAIL = "grocery_retail",
    FAST_FOOD = "fast_food",
    PHARMACY_OTC = "pharmacy_otc",
}

/** Where this chain's prices and items can be read from. */
export enum CatalogueSource {
    /** The retailer's own site, which is also where we buy. Prices are exact. */
    DIRECT = "direct",
    /**
     * Their public storefront on a delivery aggregator. Standardised and easy
     * to read, but marked up over the store's own pickup price, so what is
     * scraped here cannot be listed as-is.
     */
    AGGREGATOR = "aggregator",
    /**
     * Neither of the above carries a usable catalogue, so items come from a
     * one-off import and need a buffer against local price drift.
     */
    STATIC = "static",
}

/** Whether an order can be placed online for collection at all. */
export enum PickupSupport {
    /** Native curbside or app pickup. The normal case. */
    ONLINE = "online",
    /** Some branches only, or only through a third party. Check the branch. */
    LIMITED = "limited",
    /** No online ordering. Cannot be served until in-store runners exist. */
    NONE = "none",
}

export interface ConciergeChain {
    slug: string;
    name: string;
    tier: ConciergeTier;
    source: CatalogueSource;
    pickupSupport: PickupSupport;
    /** A paid club account we must hold to place an order at all. */
    membershipRequired: boolean;
}

/**
 * How long before the earliest window we are willing to open, per shelf.
 *
 * These are the slow end of the brief's ranges on purpose. The number is a
 * promise to a customer, and the cost of being too eager is a driver standing
 * at a counter where nothing is ready.
 *
 * Pharmacy is not in the brief's ranges. It sits between the two: an OTC
 * basket is picked from a shelf like groceries, but it is a handful of items
 * rather than a trolley.
 */
export const TIER_LEAD_MINUTES: Record<ConciergeTier, number> = {
    [ConciergeTier.FAST_FOOD]: 45,
    [ConciergeTier.GROCERY_RETAIL]: 90,
    [ConciergeTier.PHARMACY_OTC]: 60,
};

/**
 * How close to closing time a window may still open, per shelf.
 *
 * A store that shuts at nine cannot pack an order for a window opening at
 * five to nine. Groceries need longer than hot food because the picking is
 * done by staff before we arrive.
 */
export const TIER_CLOSING_BUFFER_MINUTES: Record<ConciergeTier, number> = {
    [ConciergeTier.FAST_FOOD]: 45,
    [ConciergeTier.GROCERY_RETAIL]: 60,
    [ConciergeTier.PHARMACY_OTC]: 60,
};

/**
 * How often a shelf has to be scraped again, per tier.
 *
 * A grocery price moves weekly and a menu moves monthly, which is the whole
 * reason the two differ: re-scraping a menu every week spends Apify credit on
 * a file that has not changed, and leaving a grocery shelf a month stale
 * prices milk at what it cost last month.
 */
export const TIER_REFRESH_DAYS: Record<ConciergeTier, number> = {
    [ConciergeTier.FAST_FOOD]: 30,
    [ConciergeTier.GROCERY_RETAIL]: 7,
    // Over the counter prices move about as slowly as a menu does.
    [ConciergeTier.PHARMACY_OTC]: 30,
};

/**
 * Slugs are derived rather than written out so the name stays the single
 * source of truth and the two cannot drift apart.
 */
export function chainSlug(name: string): string {
    return name
        .toLowerCase()
        .replace(/['’]/g, "")
        .replace(/[^a-z0-9]+/g, "_")
        .replace(/^_+|_+$/g, "");
}

type ChainSeed = [
    name: string,
    source: CatalogueSource,
    pickupSupport?: PickupSupport,
    membershipRequired?: boolean,
];

function build(tier: ConciergeTier, seeds: ChainSeed[]): ConciergeChain[] {
    return seeds.map(([name, source, pickupSupport, membershipRequired]) => ({
        slug: chainSlug(name),
        name,
        tier,
        source,
        pickupSupport: pickupSupport ?? PickupSupport.ONLINE,
        membershipRequired: membershipRequired ?? false,
    }));
}

const D = CatalogueSource.DIRECT;
const A = CatalogueSource.AGGREGATOR;
const S = CatalogueSource.STATIC;
const LIMITED = PickupSupport.LIMITED;
const NONE = PickupSupport.NONE;

/** Tier A: grocery, big-box and warehouse clubs. */
const GROCERY: ConciergeChain[] = build(ConciergeTier.GROCERY_RETAIL, [
    ["Walmart", D],
    ["Costco", A, PickupSupport.ONLINE, true],
    ["Kroger", D],
    ["Albertsons", D],
    ["Publix", D],
    ["Target", D],
    ["Sam's Club", A, PickupSupport.ONLINE, true],
    ["Aldi", A, LIMITED],
    ["H-E-B", D],
    ["Safeway", D],
    ["Trader Joe's", S, NONE],
    ["Whole Foods Market", D],
    ["BJ's Wholesale Club", A, PickupSupport.ONLINE, true],
    ["Meijer", A],
    ["Food Lion", A],
    ["Stop & Shop", A],
    ["Giant Food", A],
    ["Hannaford", A],
    ["Wegmans", A],
    ["Hy-Vee", A],
    ["Sprouts Farmers Market", A],
    ["The Fresh Market", A],
    ["WinCo Foods", S, NONE],
    ["ShopRite", A],
    ["Harris Teeter", A],
    ["Ralphs", A],
    ["Fred Meyer", A],
    ["Fry's Food Stores", A],
    ["King Soopers", A],
    ["Winn-Dixie", A],
    ["Save A Lot", A, LIMITED],
    ["Grocery Outlet", A, LIMITED],
    ["Piggly Wiggly", A],
    ["Giant Eagle", A],
    ["Lidl", A],
]);

/** Tier B: quick service restaurants. */
const FAST_FOOD: ConciergeChain[] = build(ConciergeTier.FAST_FOOD, [
    ["McDonald's", A],
    ["Starbucks", A],
    ["Chick-fil-A", A],
    ["Taco Bell", A],
    ["Dunkin'", A],
    ["Wendy's", A],
    ["Chipotle", A],
    ["Burger King", A],
    ["Domino's", A],
    ["Subway", A],
    ["Panda Express", A],
    ["Panera", A],
    ["Popeyes", A],
    ["Raising Cane's", A],
    ["Wingstop", A],
    ["Sonic Drive-In", A],
    ["Pizza Hut", A],
    ["Dairy Queen", A],
    ["KFC", A],
    ["Whataburger", A],
    ["Arby's", A],
    ["Jersey Mike's", A],
    ["Jack in the Box", A],
    ["Culver's", A],
    ["Papa Johns", A],
    ["Little Caesars", A],
    ["Zaxbys", A],
    ["Jimmy John's", A],
    ["In-N-Out Burger", S, NONE],
    ["Five Guys", A],
    ["Dutch Bros", A],
]);

/**
 * Tier C: pharmacy and wellness, over-the-counter only.
 *
 * Walmart and Target appear here as well as under grocery because their
 * pharmacy counters are a different aisle with different rules, and the brief
 * asks for them broken out. Nothing requiring a prescription or an ID check
 * is ever listed: see the age-restricted rules that govern ingestion.
 */
const PHARMACY: ConciergeChain[] = build(ConciergeTier.PHARMACY_OTC, [
    ["CVS Pharmacy", A],
    ["Walgreens", A],
    ["Rite Aid", A],
    ["Walmart Pharmacy", D],
    ["Target CVS Health", D],
    ["GNC", A],
    ["The Vitamin Shoppe", A],
]);

export const CONCIERGE_CHAINS: ReadonlyArray<ConciergeChain> = [
    ...GROCERY,
    ...FAST_FOOD,
    ...PHARMACY,
];

const BY_SLUG = new Map(CONCIERGE_CHAINS.map((c) => [c.slug, c]));

export function chainBySlug(slug: string | null | undefined): ConciergeChain | null {
    if (!slug) return null;
    return BY_SLUG.get(String(slug).trim().toLowerCase()) ?? null;
}

export function chainsForTier(tier: ConciergeTier): ConciergeChain[] {
    return CONCIERGE_CHAINS.filter((c) => c.tier === tier);
}

/** Chains that cannot currently be ordered from online, so cannot be served. */
export function unservableChains(): ConciergeChain[] {
    return CONCIERGE_CHAINS.filter((c) => c.pickupSupport === PickupSupport.NONE);
}

/**
 * Where we have drivers today. A store outside these is not an error, it is
 * simply somewhere we cannot yet promise a two hour window, so the list is
 * expected to grow.
 */
export interface LaunchArea {
    city: string;
    state: string;
    zips: string[];
}

export const LAUNCH_AREAS: ReadonlyArray<LaunchArea> = [
    { city: "Los Angeles", state: "CA", zips: ["90015", "90028", "90024", "90049"] },
    { city: "Houston", state: "TX", zips: ["77002", "77004", "77005", "77024"] },
    { city: "Chicago", state: "IL", zips: ["60601", "60611", "60614", "60622"] },
    { city: "New Jersey", state: "NJ", zips: ["07102", "07302", "08817", "08901"] },
    { city: "Atlanta", state: "GA", zips: ["30303", "30305", "30308", "30309"] },
];

/** Zip codes are compared as text: a leading zero is part of the code. */
export function normaliseZip(zip: string | null | undefined): string | null {
    const digits = String(zip ?? "").trim().split("-")[0];
    return /^\d{5}$/.test(digits) ? digits : null;
}

/**
 * Every function here takes the areas as an argument, defaulting to the five
 * we opened with.
 *
 * They used to read the constant directly, which meant the only way to put a
 * city on the map was a deploy, and that a metro the postal service splits
 * across two sorting prefixes was split for us too. Greater Orlando is
 * 327xx and 328xx, so five restaurants on North Orange Blossom Trail were
 * invisible to a shopper eight miles away in Apopka. The desk can group
 * them now, and these stay pure so the rule can be tested either way.
 */
export function isLaunchZip(
    zip: string | null | undefined,
    areas: ReadonlyArray<LaunchArea> = LAUNCH_AREAS,
): boolean {
    return launchAreaForZip(zip, areas) !== null;
}

export function launchAreaForZip(
    zip: string | null | undefined,
    areas: ReadonlyArray<LaunchArea> = LAUNCH_AREAS,
): LaunchArea | null {
    const z = normaliseZip(zip);
    if (!z) return null;
    return areas.find((a) => a.zips.includes(z)) ?? null;
}

/**
 * Is this driver close enough to the store to be offered the job?
 *
 * The brief asks for "in or adjacent to" the store's zip. True adjacency
 * needs a boundary database we do not have, so this uses the two things we
 * do know, in order of confidence:
 *
 *   the same zip, which is the case this exists for;
 *   the same launch area, because those were chosen as one patch a driver
 *     works, and a driver in Hollywood can reach Westwood;
 *   the same three digit prefix, which is the postal service's own sorting
 *     area and the best proxy available outside a launch city.
 *
 * Deliberately not distance: a concierge store has no coordinates, and
 * requiring them is what would keep these jobs off every driver's screen.
 */
export function zipsAreNear(
    a: string | null | undefined,
    b: string | null | undefined,
    areas: ReadonlyArray<LaunchArea> = LAUNCH_AREAS,
): boolean {
    const x = normaliseZip(a);
    const y = normaliseZip(b);
    if (!x || !y) return false;
    if (x === y) return true;

    const areaA = launchAreaForZip(x, areas);
    const areaB = launchAreaForZip(y, areas);
    if (areaA && areaB) return areaA === areaB;
    // An area only ever adds. If one of the two is not in a named area the
    // prefix still speaks for them, which is what keeps the CVS branches at
    // 90014 and 90017 reachable from Hollywood without anyone having had to
    // list every Los Angeles zip by hand.
    return x.slice(0, 3) === y.slice(0, 3);
}

/**
 * Every zip a shopper standing in `zip` may be shown a concierge store from.
 *
 * `zipsAreNear` answers the question one pair at a time, which is the right
 * shape for dispatch and the wrong shape for a product list: the listing
 * needs the whole set up front so it can go into one `IN (...)` and the
 * database can use the index. The two must agree, so this is the same rule
 * written out: the zip itself, every other zip in its launch area, and
 * anything sharing its first three digits.
 *
 * The prefix part cannot be enumerated (there are a thousand of them and most
 * do not exist), so it comes back separately for the caller to match with a
 * LEFT(...) comparison.
 */
export function nearbyZipRule(
    zip: string | null | undefined,
    areas: ReadonlyArray<LaunchArea> = LAUNCH_AREAS,
): {
    zips: string[];
    prefix: string;
} | null {
    const target = normaliseZip(zip);
    if (!target) return null;
    const area = launchAreaForZip(target, areas);
    const zips = new Set<string>([target]);
    if (area) for (const z of area.zips) zips.add(z);
    return { zips: [...zips], prefix: target.slice(0, 3) };
}

/**
 * The tier behind a screen's name.
 *
 * The app asks for "grocery", "food" or "pharmacy"; a store carries a tier.
 * One map, so the products endpoint, the stores endpoint and the shelf
 * lookup cannot drift apart.
 */
export function tierForScreen(screen: string | null | undefined): ConciergeTier | null {
    switch ((screen || "").toLowerCase()) {
        case "grocery":
            return ConciergeTier.GROCERY_RETAIL;
        case "food":
            return ConciergeTier.FAST_FOOD;
        case "pharmacy":
            return ConciergeTier.PHARMACY_OTC;
        default:
            return null;
    }
}

/** The inverse: the screen a tier's stores belong on. */
export function screenForTier(tier: ConciergeTier | null | undefined): string | null {
    switch (tier) {
        case ConciergeTier.GROCERY_RETAIL:
            return "grocery";
        case ConciergeTier.FAST_FOOD:
            return "food";
        case ConciergeTier.PHARMACY_OTC:
            return "pharmacy";
        default:
            return null;
    }
}
