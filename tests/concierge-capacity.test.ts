import {
    assessConciergeCapacity,
    isHeavyBulk,
    MAX_CONCIERGE_UNITS,
    SUV_UNIT_THRESHOLD,
    MAX_HEAVY_BULK_UNITS,
} from "../src/config/concierge-capacity";
import {
    temperatureClassOf,
    hasTemperatureSensitiveItems,
    minutesUntilPlaceHotOrder,
} from "../src/config/temperature-sensitive";
import { VehicleType } from "../src/models/vehicle-pricing";

/**
 * A scraped catalogue has no weights or dimensions, so the measured tier
 * answers CAR for everything. These rules are the only thing standing between
 * a month of groceries and a motorbike, which makes the false positives worth
 * as much attention as the true ones: an SUV nobody needed loses the order.
 */

const line = (name: string, quantity = 1) => ({ name, quantity });

describe("spotting what comes on a trolley", () => {
    it("knows the formats that mean bulk", () => {
        expect(isHeavyBulk("Poland Spring Water 24 Pack")).toBe(true);
        expect(isHeavyBulk("Coca-Cola case of 12")).toBe(true);
        expect(isHeavyBulk("Tidy Cats Cat Litter")).toBe(true);
        expect(isHeavyBulk("Kingsford Charcoal Briquettes")).toBe(true);
        expect(isHeavyBulk("Match Light Charcoal")).toBe(true);
        expect(isHeavyBulk("Miracle-Gro Potting Soil")).toBe(true);
        expect(isHeavyBulk("Purina Dog Food")).toBe(true);
        expect(isHeavyBulk("Jasmine Rice Sack")).toBe(true);
        expect(isHeavyBulk("Water Softener Salt")).toBe(true);
        expect(isHeavyBulk("25 lb Flour")).toBe(true);
    });

    it("does not flag ordinary shopping", () => {
        // Each of these shares a word with a rule above. Flagging them costs
        // the customer an SUV they do not need.
        for (const name of [
            "Bottled Water 500ml",
            "iPhone Case",
            "Soil Association Organic Eggs",
            "Dog Treats",
            "Rice Cakes",
            "Sea Salt Grinder",
            "Charcoal Face Mask",
            "Diet Coke 2L",
        ]) {
            expect(isHeavyBulk(name)).toBe(false);
        }
    });

    it("says no to an empty name", () => {
        expect(isHeavyBulk(null)).toBe(false);
        expect(isHeavyBulk("")).toBe(false);
        expect(isHeavyBulk("   ")).toBe(false);
    });
});

describe("whether the basket fits", () => {
    it("lets a normal shop through with nothing to say", () => {
        const v = assessConciergeCapacity([line("Milk", 2), line("Bread", 1)]);
        expect(v.units).toBe(3);
        expect(v.requiredTier).toBeNull();
        expect(v.tooLarge).toBe(false);
        expect(v.notice).toBeNull();
    });

    it("asks for a large vehicle past the unit threshold", () => {
        const v = assessConciergeCapacity([line("Yoghurt", SUV_UNIT_THRESHOLD + 1)]);
        expect(v.requiredTier).toBe(VehicleType.SUV);
        expect(v.tooLarge).toBe(false);
        expect(v.notice).toContain("Large vehicle");
    });

    it("leaves the threshold itself alone", () => {
        // Off by one here means every twenty item shop waits for an SUV.
        expect(assessConciergeCapacity([line("Yoghurt", SUV_UNIT_THRESHOLD)]).requiredTier).toBeNull();
    });

    it("asks for a large vehicle on three sacks, whatever the count", () => {
        const v = assessConciergeCapacity([line("Cat Litter", MAX_HEAVY_BULK_UNITS + 1)]);
        expect(v.heavyBulkUnits).toBe(MAX_HEAVY_BULK_UNITS + 1);
        expect(v.requiredTier).toBe(VehicleType.SUV);
    });

    it("lets two sacks ride in a car", () => {
        expect(assessConciergeCapacity([line("Charcoal", MAX_HEAVY_BULK_UNITS)]).requiredTier).toBeNull();
    });

    it("refuses a basket that is two trips, and says why", () => {
        const v = assessConciergeCapacity([line("Yoghurt", MAX_CONCIERGE_UNITS + 1)]);
        expect(v.tooLarge).toBe(true);
        expect(v.notice).toContain("split this into two orders");
        expect(v.notice).toContain(String(MAX_CONCIERGE_UNITS));
    });

    it("lets the cap itself through", () => {
        expect(assessConciergeCapacity([line("Yoghurt", MAX_CONCIERGE_UNITS)]).tooLarge).toBe(false);
    });

    it("counts units, not lines", () => {
        const v = assessConciergeCapacity([line("A", 10), line("B", 12)]);
        expect(v.units).toBe(22);
        expect(v.requiredTier).toBe(VehicleType.SUV);
    });

    it("ignores a broken quantity rather than throwing", () => {
        const v = assessConciergeCapacity([
            { name: "Milk", quantity: Number.NaN },
            { name: "Bread", quantity: -3 },
            { name: "Eggs", quantity: 2 },
        ]);
        expect(v.units).toBe(2);
    });

    it("has nothing to say about an empty basket", () => {
        const v = assessConciergeCapacity([]);
        expect(v.units).toBe(0);
        expect(v.requiredTier).toBeNull();
        expect(v.tooLarge).toBe(false);
    });
});

describe("what cannot sit in a boot", () => {
    it("knows frozen from chilled from hot", () => {
        expect(temperatureClassOf("Ben & Jerry's Ice Cream")).toBe("frozen");
        expect(temperatureClassOf("Whole Milk 2L")).toBe("chilled");
        expect(temperatureClassOf("Large Pepperoni Pizza")).toBe("hot");
        expect(temperatureClassOf("Caramel Latte")).toBe("hot");
    });

    it("calls a frozen pizza frozen, not hot", () => {
        // Handled as hot food it would be placed at the last minute for no
        // reason, and the order would be late for nothing.
        expect(temperatureClassOf("Frozen Pizza Margherita")).toBe("frozen");
    });

    it("has nothing to say about a tin of beans", () => {
        expect(temperatureClassOf("Heinz Baked Beans")).toBeNull();
        expect(temperatureClassOf("Toilet Roll 9 Pack")).toBeNull();
        expect(temperatureClassOf(null)).toBeNull();
    });

    it("flags an order when any one line needs it", () => {
        expect(
            hasTemperatureSensitiveItems({
                items: [{ productName: "Bread" }, { productName: "Ice Cream" }],
            }),
        ).toBe(true);
        expect(
            hasTemperatureSensitiveItems({ items: [{ productName: "Bread" }] }),
        ).toBe(false);
        expect(hasTemperatureSensitiveItems({ items: null })).toBe(false);
    });
});

describe("holding a hot order back", () => {
    const at = (h: number, m = 0) => new Date(2026, 11, 19, h, m, 0, 0);

    it("says how long to wait before placing it", () => {
        // Window opens at 14:00, so it goes in at 13:30. At noon there is
        // an hour and a half still to wait.
        expect(minutesUntilPlaceHotOrder(at(14), at(12))).toBe(90);
    });

    it("says nothing once it is time", () => {
        expect(minutesUntilPlaceHotOrder(at(14), at(13, 30))).toBeNull();
        expect(minutesUntilPlaceHotOrder(at(14), at(13, 45))).toBeNull();
        expect(minutesUntilPlaceHotOrder(at(14), at(15))).toBeNull();
    });

    it("says nothing without a window", () => {
        expect(minutesUntilPlaceHotOrder(null, at(12))).toBeNull();
        expect(minutesUntilPlaceHotOrder("not a date", at(12))).toBeNull();
    });
});
