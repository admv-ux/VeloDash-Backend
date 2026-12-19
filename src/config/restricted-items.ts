/**
 * Items we will not carry, and why.
 *
 * Alcohol, tobacco, lottery and anything needing a pharmacist or an ID check
 * all have the same operational problem: a driver is refused at the counter,
 * or is handed goods they are not licensed to pass to a stranger at a door.
 * Neither failure is recoverable once the order is paid, so these are kept
 * out of the catalogue at ingestion rather than caught at pickup.
 *
 * The bias is deliberately towards refusing. A wrongly excluded jar of sauce
 * is an item a customer cannot buy; a wrongly included bottle of wine is a
 * driver standing at a till with an order they cannot collect.
 */

export interface RestrictedRule {
    reason: string;
    pattern: RegExp;
}

/**
 * Things that read as restricted but are not.
 *
 * Checked before the rules below, because the plain words appear inside
 * ordinary groceries: root beer is a soda, wine vinegar is a condiment, and
 * rubbing alcohol is a first-aid item no one needs ID for.
 */
const EXEMPT = new RegExp(
    [
        "non[-\\s]?alcoholic",
        "alcohol[-\\s]?free",
        "zero[-\\s]?proof",
        "(rubbing|isopropyl|denatured) alcohol",
        "alcohol (wipes?|swabs?|pads?|prep)",
        "root beer",
        "ginger (beer|ale)",
        "(wine|cider) vinegar",
        "birch beer",
    ].join("|"),
    "i",
);

/**
 * Drink brands that never say what they are.
 *
 * A keyword list alone misses most of the aisle: "Corona Extra 12 pack" and
 * "Tito's Handmade" contain no word meaning alcohol. The scraped category
 * usually gives it away, but not every actor emits one, so the common brands
 * are named here as well.
 *
 * Several are written with the product word attached on purpose, because the
 * brand alone is an ordinary English word and would cost us real groceries:
 * "truly", "patron", "cupcake" and "natural light" are the ones that bite.
 */
const ALCOHOL_BRANDS = [
    "corona (extra|light|premier)", "budweiser", "bud light", "coors", "heineken",
    "stella artois", "modelo", "michelob", "pabst", "guinness", "dos equis",
    "blue moon", "sam adams", "samuel adams", "yuengling", "sierra nevada",
    "lagunitas", "miller (lite|high life|genuine)", "white claw", "truly hard",
    "mike'?s hard", "twisted tea", "smirnoff", "absolut", "grey goose",
    "tito'?s", "bacardi", "captain morgan", "jack daniel", "jameson",
    "johnnie walker", "crown royal", "hennessy", "jose cuervo", "don julio",
    "ciroc", "svedka", "fireball", "malibu rum", "baileys irish", "kahlua",
    "jagermeister", "casamigos", "patron (silver|reposado|anejo|tequila)",
    "barefoot", "yellow ?tail", "josh cellars", "kendall[-\\s]?jackson",
    "robert mondavi", "sutter home", "apothic", "beringer", "woodbridge",
    "franzia", "carlo rossi", "cupcake vineyards", "meiomi", "la marca",
    "veuve clicquot", "moet", "dom perignon",
];

export const RESTRICTED_RULES: ReadonlyArray<RestrictedRule> = [
    {
        reason: "alcohol",
        pattern: new RegExp(
            [
                `\\b(${ALCOHOL_BRANDS.join("|")})\\b`,
                "\\b(beer|wine|vodka|whisk(e)?y|bourbon|scotch|rum|gin|tequila|mezcal)\\b",
                "\\b(liqueur|brandy|cognac|sake|vermouth|schnapps|absinthe|moonshine)\\b",
                "\\b(champagne|prosecco|merlot|chardonnay|cabernet|pinot|riesling|rose wine)\\b",
                "\\b(lager|ale|stout|porter|ipa|pilsner|cider|seltzer hard|hard seltzer)\\b",
                "\\b(alcohol|alcoholic|spirits|booze|malt liquor|abv)\\b",
            ].join("|"),
            "i",
        ),
    },
    {
        reason: "tobacco or nicotine",
        // Brands again, for the same reason as the drinks: a pack of
        // Marlboro says neither "tobacco" nor "cigarette" anywhere on it.
        // "Kool" is left out on purpose, because it would take Kool-Aid with
        // it, and so is "Grizzly", which is a brand of other things too.
        pattern: new RegExp(
            [
                "\\b(tobacco|cigarettes?|cigars?|cigarillo|vape|vaping)\\b",
                "\\b(e[-\\s]?liquid|e[-\\s]?cig\\w*|nicotine|snus|snuff|hookah|shisha)\\b",
                "\\b(rolling papers?|chewing tobacco|dip(ping)? tobacco)\\b",
                "\\b(marlboro|newport|camel|winston|pall mall|lucky strike|parliament)\\b",
                "\\b(american spirit|virginia slims|copenhagen|skoal|juul|zyn|vuse|njoy)\\b",
                "\\b(black ?& ?mild|swisher sweets?|backwoods|elf bar|puff bar)\\b",
            ].join("|"),
            "i",
        ),
    },
    {
        reason: "prescription only",
        pattern: /\b(prescription|rx[-\s]?only|\brx\b|pharmacist|controlled substance)\b/i,
    },
    {
        reason: "ID-restricted medicine",
        pattern:
            /\b(pseudoephedrine|ephedrine|sudafed|claritin[-\s]?d|zyrtec[-\s]?d|allegra[-\s]?d|mucinex[-\s]?d|behind[-\s]the[-\s]counter)\b/i,
    },
    {
        reason: "lottery or gaming",
        pattern: /\b(lottery|lotto|scratch[-\s]?off|scratchers?|powerball|mega millions)\b/i,
    },
];

/**
 * Why this item may not be carried, or null if it may.
 *
 * Both the name and the scraped category are checked: an aggregator export
 * often files a bottle under a "Beer & Wine" aisle while naming it only by
 * its brand, so neither field alone catches everything.
 */
export function restrictedReason(
    name: string | null | undefined,
    category?: string | null,
): string | null {
    const haystack = `${name ?? ""} ${category ?? ""}`.trim();
    if (!haystack) return null;
    if (EXEMPT.test(haystack)) return null;
    for (const rule of RESTRICTED_RULES) {
        if (rule.pattern.test(haystack)) return rule.reason;
    }
    return null;
}
