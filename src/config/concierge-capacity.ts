/**
 * Will this concierge basket fit in a car?
 *
 * The ordinary answer comes from `computeRequiredVehicleTier`, which measures
 * weight and volume. That is useless here: a catalogue scraped from a shop's
 * website carries no dimensions at all, so every concierge basket, from a
 * coffee to a month of groceries, falls back to CAR and gets sent to whoever
 * is nearest on a motorbike.
 *
 * So this judges the two things a scraped catalogue does tell us: how many
 * units there are, and whether the name of the thing is something that comes
 * in a sack, a case or a drum.
 */

import { VehicleType } from "../models/vehicle-pricing";

/** Past this, it is two trips, and we say so before the money is taken. */
export const MAX_CONCIERGE_UNITS = 40;

/** Past this, a saloon car is optimistic. */
export const SUV_UNIT_THRESHOLD = 20;

/** Two of these fit in a boot. Three do not. */
export const MAX_HEAVY_BULK_UNITS = 2;

/**
 * Names that mean "this comes on a trolley".
 *
 * Deliberately specific. A loose `water` would catch a bottle of water and a
 * loose `case` would catch a phone case, so each pattern names the format as
 * well as the thing. Missing a bulky item costs a driver a second trip;
 * flagging a normal one costs a customer an SUV they did not need, and the
 * second is the one that loses the order.
 */
const HEAVY_BULK = [
    /\b(24|32|35|40|48)\s*(pack|pk|ct|count)\b/i,
    /\bcase of\b/i,
    /\b(water|soda|cola|seltzer|beer)\s*(case|flat|pack of \d+)\b/i,
    /\b\d{2,}\s*(lb|lbs|pound|kg)\b/i,
    /\b(cat|dog|pet)\s*(litter|food)\b/i,
    // Both of these need their format naming. Bare "charcoal" refuses a face
    // mask and bare "soil" refuses anything by the Soil Association.
    /\bcharcoal\s*(briquettes?|bag|lump)\b/i,
    /\b(lump|instant|quick[- ]?light|match[- ]?light)\s*charcoal\b/i,
    /\b(potting|garden|top)\s*soil\b/i,
    /\bsoil\s*(bag|mix)\b/i,
    /\bmulch\b/i,
    /\bsoftener salt\b/i,
    /\bpropane\b/i,
    /\b(rice|flour|sugar)\s*(sack|bag)\b/i,
    /\bbulk\b/i,
];

export function isHeavyBulk(name: string | null | undefined): boolean {
    const n = (name || "").trim();
    if (!n) return false;
    return HEAVY_BULK.some((re) => re.test(n));
}

export interface CapacityLine {
    name: string | null | undefined;
    quantity: number;
}

export interface CapacityVerdict {
    units: number;
    heavyBulkUnits: number;
    /** Null when a car is fine. */
    requiredTier: VehicleType | null;
    /** True when the basket has to be split rather than dispatched. */
    tooLarge: boolean;
    /** Shown to the customer. Null when there is nothing to say. */
    notice: string | null;
}

/**
 * Pure, so the rule can be tested without a cart, a driver or a database.
 * Both the basket screen and checkout read it, which is what keeps the badge
 * the customer sees and the refusal they hit from disagreeing.
 */
export function assessConciergeCapacity(lines: CapacityLine[]): CapacityVerdict {
    let units = 0;
    let heavyBulkUnits = 0;

    for (const line of lines) {
        const qty = Math.max(0, Math.floor(Number(line.quantity) || 0));
        units += qty;
        if (isHeavyBulk(line.name)) heavyBulkUnits += qty;
    }

    if (units > MAX_CONCIERGE_UNITS) {
        return {
            units,
            heavyBulkUnits,
            requiredTier: VehicleType.SUV,
            tooLarge: true,
            notice: `That is ${units} items. We can carry ${MAX_CONCIERGE_UNITS} in one run, so please split this into two orders.`,
        };
    }

    const needsLarge = heavyBulkUnits > MAX_HEAVY_BULK_UNITS || units > SUV_UNIT_THRESHOLD;
    return {
        units,
        heavyBulkUnits,
        requiredTier: needsLarge ? VehicleType.SUV : null,
        tooLarge: false,
        notice: needsLarge
            ? "Large vehicle recommended. This basket needs an SUV or an estate, so it may take a little longer to find a driver."
            : null,
    };
}
