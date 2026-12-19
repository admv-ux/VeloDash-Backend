import { AppDataSource } from "../src/db/data-source";
import {
    MerchantAccessService,
    DEFAULT_MERCHANT_COUNTRIES,
    countryAllowed,
    parseCountryList,
} from "../src/services/merchant-access-service";

/**
 * Where selling is open.
 *
 * Getting this wrong in one direction puts goods on a shelf that nothing can
 * collect or ship; in the other it closes Ghana, which is the only market
 * where merchants actually stock the shelf today. Both are silent failures,
 * so the list and the gate are pinned here.
 */

const wire = (settingsRow: any, user: any = { id: "u1", country: "GH" }) => {
    const settings = { findOne: jest.fn().mockResolvedValue(settingsRow) };
    const users = { findOne: jest.fn().mockResolvedValue(user) };
    jest.spyOn(AppDataSource, "getRepository").mockImplementation(((entity: any) => {
        const name = typeof entity === "function" ? entity.name : String(entity);
        return name === "PlatformSettings" ? settings : users;
    }) as any);
    return { service: new MerchantAccessService(), settings, users };
};

beforeEach(() => jest.restoreAllMocks());

describe("parseCountryList", () => {
    it("trims, upper cases and drops the blanks", () => {
        expect(parseCountryList(" gh , ,NG ,ke")).toEqual(["GH", "NG", "KE"]);
    });

    it.each([null, undefined, 42, {}])("survives %p", (v) => {
        expect(Array.isArray(parseCountryList(v as any))).toBe(true);
    });
});

describe("countryAllowed", () => {
    const list = ["GH", "NG"];

    it("matches whatever case it is given", () => {
        expect(countryAllowed(list, "gh")).toBe(true);
        expect(countryAllowed(list, " Gh ")).toBe(true);
    });

    it("refuses the markets we stock ourselves", () => {
        for (const c of ["US", "CA", "GB", "DE", "FR"]) {
            expect(countryAllowed(list, c)).toBe(false);
        }
    });

    it("refuses an empty country rather than letting it through", () => {
        expect(countryAllowed(list, "")).toBe(false);
        expect(countryAllowed(list, null)).toBe(false);
    });
});

describe("allowedCountries", () => {
    it("ships with Ghana open", async () => {
        const { service } = wire(null);
        expect(await service.allowedCountries()).toContain("GH");
    });

    it("leaves the US, Canada and Europe out of the default", async () => {
        const list = parseCountryList(DEFAULT_MERCHANT_COUNTRIES);
        for (const c of ["US", "CA", "GB", "DE", "FR", "IE", "NL"]) {
            expect(list).not.toContain(c);
        }
    });

    it("takes the list from the global settings row", async () => {
        const { service, settings } = wire({ merchantCountries: "GH,ZA" });
        expect(await service.allowedCountries()).toEqual(["GH", "ZA"]);
        expect(settings.findOne).toHaveBeenCalledWith({ where: { country: "DEFAULT" } });
    });

    it("falls back rather than closing every market on an empty field", async () => {
        // One cleared settings box must not take Ghana offline.
        const { service } = wire({ merchantCountries: "   " });
        expect(await service.allowedCountries()).toContain("GH");
    });
});

describe("canUserSell", () => {
    it("reads the account's own country, not the request's", async () => {
        const { service, users } = wire({ merchantCountries: "GH" }, { id: "u1", country: "GH" });
        expect(await service.canUserSell("u1")).toBe(true);
        expect(users.findOne).toHaveBeenCalledWith({ where: { id: "u1" } });
    });

    it("refuses a merchant in a market we stock ourselves", async () => {
        const { service } = wire({ merchantCountries: "GH" }, { id: "u1", country: "US" });
        expect(await service.canUserSell("u1")).toBe(false);
    });

    it("refuses an account that is gone", async () => {
        const { service } = wire({ merchantCountries: "GH" }, null);
        expect(await service.canUserSell("u1")).toBe(false);
    });

    it("refuses an account with no country on it", async () => {
        const { service } = wire({ merchantCountries: "GH" }, { id: "u1", country: null });
        expect(await service.canUserSell("u1")).toBe(false);
    });
});

describe("assertCanSell", () => {
    it("says the same thing the app shows, and names the way forward", async () => {
        const { service } = wire({ merchantCountries: "GH" }, { id: "u1", country: "US" });
        await expect(service.assertCanSell("u1")).rejects.toThrow(/Apply to sell/i);
    });

    it("is quiet where selling is open", async () => {
        const { service } = wire({ merchantCountries: "GH" }, { id: "u1", country: "GH" });
        await expect(service.assertCanSell("u1")).resolves.toBeUndefined();
    });
});
