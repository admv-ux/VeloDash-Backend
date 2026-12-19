/**
 * Which items cannot sit in a boot.
 *
 * A concierge order waits twice: once while the store packs it, once while a
 * driver is found. Ice cream and hot chicken survive neither, and the desk
 * cannot tell from an order line which is which, because a scraped catalogue
 * has no temperature field.
 *
 * So the name decides, the same way the shelf does. This is advisory: it
 * tells the desk to place a hot order late and to chase a frozen one, and it
 * never refuses anything, because a wrong guess here must not cost a sale.
 */

export type TemperatureClass = "frozen" | "chilled" | "hot";

const FROZEN = [
    /\bice\s*cream\b/i,
    /\bfrozen\b/i,
    /\bpopsicle|ice\s*lolly|ice\s*pops?\b/i,
    /\bgelato|sorbet|sherbet\b/i,
    /\bfrozen\s*(pizza|veg|vegetables|fries|waffles)\b/i,
];

const CHILLED = [
    /\b(fresh\s*)?milk\b/i,
    /\byogh?urt\b/i,
    /\bcream\s*cheese\b/i,
    /\bdouble\s*cream|heavy\s*cream|whipping\s*cream\b/i,
    /\braw\s*(chicken|beef|pork|lamb|fish|shrimp|prawns?)\b/i,
    /\bsashimi|sushi\b/i,
    /\bdeli\s*(meat|slices)\b/i,
    /\bsalad\s*(kit|bag|bowl)\b/i,
];

const HOT = [
    /\bhot\s*(food|meal|sandwich|coffee|chocolate)\b/i,
    /\bpizza\b/i,
    /\bburger\b/i,
    /\bfries\b/i,
    /\bfried\s*chicken\b/i,
    /\bnuggets?\b/i,
    /\bburrito|taco|quesadilla\b/i,
    /\bnoodle\s*(soup|bowl)\b/i,
    /\blatte|cappuccino|espresso|americano\b/i,
];

// "Frozen pizza" is frozen, not hot, and a frozen pizza handled as hot food
// gets placed at the last minute for no reason.
export function temperatureClassOf(name: string | null | undefined): TemperatureClass | null {
    const n = (name || "").trim();
    if (!n) return null;
    if (FROZEN.some((re) => re.test(n))) return "frozen";
    if (CHILLED.some((re) => re.test(n))) return "chilled";
    if (HOT.some((re) => re.test(n))) return "hot";
    return null;
}

/**
 * How long before the window opens a hot order should be placed.
 *
 * Fast food bought an hour early is fast food that arrives cold, so the desk
 * holds these and places them near the end. Grocery is the opposite: somebody
 * has to walk the aisles, so it goes in as early as possible.
 */
export const HOT_FOOD_PLACE_BEFORE_MINUTES = 30;

/**
 * Should this order be left alone for now?
 *
 * Returns the minutes still to wait, or null when it is time. Pure, so the
 * queue's "not yet" badge and any future automation read the same clock.
 */
export function minutesUntilPlaceHotOrder(
    windowStart: Date | string | null | undefined,
    now: Date = new Date(),
): number | null {
    if (!windowStart) return null;
    const opens = new Date(windowStart);
    if (Number.isNaN(opens.getTime())) return null;

    const placeAt = opens.getTime() - HOT_FOOD_PLACE_BEFORE_MINUTES * 60_000;
    const waitMs = placeAt - now.getTime();
    if (waitMs <= 0) return null;
    return Math.ceil(waitMs / 60_000);
}

/** Does any line on this order need handling at a temperature? */
export function hasTemperatureSensitiveItems(order: {
    items?: Array<{ productName?: string | null; name?: string | null }> | null;
}): boolean {
    const items = order.items || [];
    return items.some((i) => temperatureClassOf(i?.productName ?? i?.name) !== null);
}
