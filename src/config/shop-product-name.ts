/**
 * Tidy a supplier's product name without rewriting it.
 *
 * Dropship titles arrive as the supplier typed them, and a few arrive with
 * words run together: "Bounce HouseInflatable Bounce Castle", "for Kids
 * 3-12Outdoor/Indoor". A shopper reads that as a typo and a crawler reads it
 * as one long nonsense word, so it is worth fixing. What is NOT worth doing
 * is guessing: most run-together capitals in this catalogue are real brand
 * names (SoundPEATS, MagSafe, PowerTrim, QuietBuds, iWatch, WiFi), and a
 * clever rule that splits those does far more damage than the typos it fixes.
 *
 * So only two things happen here. A digit followed straight by a capitalised
 * word is split, because no brand is spelled that way. And a short list of
 * named phrases is corrected literally. Everything else is left exactly as
 * the supplier sent it.
 */

/**
 * Phrases seen glued together in the live catalogue, with the fix.
 *
 * Literal strings rather than patterns: each one was looked at individually,
 * and the list is meant to be read and checked by a person.
 */
export const NAME_FIXES: ReadonlyArray<readonly [string, string]> = [
    ["Bounce HouseInflatable", "Bounce House Inflatable"],
];

/**
 * A digit against a capitalised word, as in "22Inch" or "3-12Outdoor".
 *
 * The capitalised word must be at least three letters so a unit or a model
 * suffix ("4K", "1080P", "18K") is left alone.
 */
const DIGIT_THEN_WORD = /(\d)([A-Z][a-z]{2,})/g;

/** The product name as it should be stored. */
export function cleanProductName(raw: string | null | undefined): string {
    let name = String(raw ?? "");
    for (const [from, to] of NAME_FIXES) {
        if (name.includes(from)) name = name.split(from).join(to);
    }
    return name.replace(DIGIT_THEN_WORD, "$1 $2").replace(/\s{2,}/g, " ").trim();
}
