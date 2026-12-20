import {
    ConciergeService,
    cleanServiceAreas,
} from "../src/services/concierge-service";
import {
    LAUNCH_AREAS,
    launchAreaForZip,
    nearbyZipRule,
    zipsAreNear,
} from "../src/config/concierge-chains";
import { conciergeJobVisibleTo } from "../src/services/delivery-service";

/**
 * Greater Orlando is split across two postal sorting prefixes, 327xx and
 * 328xx. Five restaurants on North Orange Blossom Trail (32810) were
 * therefore invisible to a shopper eight miles away in Apopka (32703), and
 * no amount of correct code would have fixed it, because the rule had no
 * way to be told that those two halves are one place.
 */
const ORLANDO = [{ city: "Orlando", state: "FL", zips: ["32702", "32703", "32714", "32810"] }];

describe("cleanServiceAreas", () => {
    it("keeps a well formed area", () => {
        expect(cleanServiceAreas(ORLANDO)).toEqual(ORLANDO);
    });

    it("drops a zip that lost its leading zero", () => {
        // 7102 is not 07102, and matching it against the wrong city is worse
        // than dropping it.
        expect(cleanServiceAreas([{ city: "Newark", state: "nj", zips: [7102, "07302"] }])).toEqual([
            { city: "Newark", state: "NJ", zips: ["07302"] },
        ]);
    });

    it("drops an area with no city or no usable zip", () => {
        expect(cleanServiceAreas([{ city: "", zips: ["32810"] }])).toEqual([]);
        expect(cleanServiceAreas([{ city: "Nowhere", zips: [] }])).toEqual([]);
        expect(cleanServiceAreas([{ city: "Nowhere", zips: ["abc", "1234"] }])).toEqual([]);
    });

    it("dedupes zips and takes anything that is not a list as nothing", () => {
        expect(cleanServiceAreas([{ city: "X", state: "FL", zips: ["32810", "32810"] }])).toEqual([
            { city: "X", state: "FL", zips: ["32810"] },
        ]);
        expect(cleanServiceAreas(null)).toEqual([]);
        expect(cleanServiceAreas("areas")).toEqual([]);
    });
});

describe("an area the desk named", () => {
    it("puts two halves of one metro together", () => {
        expect(zipsAreNear("32703", "32810")).toBe(false);
        expect(zipsAreNear("32703", "32810", ORLANDO)).toBe(true);
    });

    it("carries the same answer into the product list", () => {
        expect(nearbyZipRule("32703")!.zips).toEqual(["32703"]);
        expect(nearbyZipRule("32703", ORLANDO)!.zips.sort()).toEqual([
            "32702",
            "32703",
            "32714",
            "32810",
        ]);
    });

    it("and into what a driver is offered", () => {
        const released = new Date("2026-12-20T12:00:00Z");
        const later = new Date("2026-12-20T12:10:00Z");
        expect(conciergeJobVisibleTo("32703", "32810", released, later, false)).toBe(false);
        expect(conciergeJobVisibleTo("32703", "32810", released, later, false, ORLANDO)).toBe(true);
    });

    it("only ever adds, so a zip outside every area still has its prefix", () => {
        // The CVS branches at 90014 and 90017 are in no named area, and a
        // shopper in Hollywood must still reach them.
        expect(zipsAreNear("90028", "90014", ORLANDO)).toBe(true);
        expect(zipsAreNear("32703", "90014", ORLANDO)).toBe(false);
    });

    it("names the area a zip is in, and nothing for one that is in none", () => {
        expect(launchAreaForZip("32810", ORLANDO)!.city).toBe("Orlando");
        expect(launchAreaForZip("90028", ORLANDO)).toBeNull();
        expect(launchAreaForZip("90028")!.city).toBe("Los Angeles");
    });
});

describe("where the areas come from", () => {
    function svcWith(stored: unknown) {
        const svc = Object.create(ConciergeService.prototype) as any;
        const row: any = { country: "DEFAULT", conciergeServiceAreas: stored };
        svc.settingsRepo = {
            findOne: async ({ where }: any) => (where.country === "DEFAULT" ? row : null),
            save: async (r: any) => r,
        };
        return { svc, row };
    }

    it("uses the cities in config when nothing is stored", async () => {
        const { svc } = svcWith([]);
        expect(await svc.serviceAreas()).toBe(LAUNCH_AREAS);
    });

    it("uses the cities in config when the stored value is nonsense", async () => {
        const { svc } = svcWith([{ city: "", zips: [] }]);
        expect(await svc.serviceAreas()).toBe(LAUNCH_AREAS);
    });

    it("uses what is stored when it is usable", async () => {
        const { svc } = svcWith(ORLANDO);
        expect(await svc.serviceAreas()).toEqual(ORLANDO);
    });

    it("falls back to config rather than throwing when settings cannot be read", async () => {
        const svc = Object.create(ConciergeService.prototype) as any;
        svc.settingsRepo = {
            findOne: async () => {
                throw new Error("database is away");
            },
        };
        expect(await svc.serviceAreas()).toBe(LAUNCH_AREAS);
    });

    it("answers from cache rather than reading settings for every shelf", async () => {
        const svc = Object.create(ConciergeService.prototype) as any;
        const findOne = jest.fn(async () => ({ conciergeServiceAreas: ORLANDO }));
        svc.settingsRepo = { findOne };
        await svc.serviceAreas();
        await svc.serviceAreas();
        await svc.serviceAreas();
        expect(findOne).toHaveBeenCalledTimes(1);
    });

    it("forgets the cache the moment the desk saves", async () => {
        const { svc, row } = svcWith([]);
        expect(await svc.serviceAreas()).toBe(LAUNCH_AREAS);
        await svc.setServiceAreas(ORLANDO);
        expect(row.conciergeServiceAreas).toEqual(ORLANDO);
        expect(await svc.serviceAreas()).toEqual(ORLANDO);
    });

    it("clearing them restores the cities in config rather than closing the map", async () => {
        const { svc, row } = svcWith(ORLANDO);
        expect(await svc.serviceAreas()).toEqual(ORLANDO);
        await svc.setServiceAreas([]);
        expect(row.conciergeServiceAreas).toEqual([]);
        expect(await svc.serviceAreas()).toBe(LAUNCH_AREAS);
    });

    it("refuses when platform settings have never been written", async () => {
        const svc = Object.create(ConciergeService.prototype) as any;
        svc.settingsRepo = { findOne: async () => null };
        await expect(svc.setServiceAreas(ORLANDO)).rejects.toThrow(/Platform settings/);
    });
});
