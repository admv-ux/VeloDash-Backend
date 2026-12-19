import { AppDataSource } from "../db/data-source";
import { PlatformSettings } from "../models/platform-settings";
import { User } from "../models/user";
import { createServiceLogger } from "../utils/logger";

const log = createServiceLogger("MerchantAccess");

/**
 * Where somebody may sell on VeloDash, and where they may only apply.
 *
 * Outside these countries the marketplace is stocked by us, not by merchants:
 * the catalogue is either shipped from our own supply or bought from a chain
 * by the concierge desk. Letting a shop in Chicago list its own goods there
 * would put items on the same shelf that nothing can collect or ship.
 *
 * So the merchant side of the app is closed in those countries and the
 * customer side offers Apply to Sell instead, which lands in the same queue
 * the storefront's own enquiries do.
 */

/** The row the list is kept on, as with every other global setting. */
export const ACCESS_SETTINGS_COUNTRY = "DEFAULT";

/**
 * The markets a merchant may list in today.
 *
 * Ghana is the live one. The rest are the African markets the app already
 * treats as service-provider countries, kept so turning one on is a setting
 * rather than a release.
 */
export const DEFAULT_MERCHANT_COUNTRIES =
    "GH,NG,KE,ZA,TZ,UG,BJ,BF,CM,CI,GA,GN,GW,LR,ML,NE,SN,SL,TG";

export function parseCountryList(raw: unknown): string[] {
    return String(raw ?? "")
        .split(",")
        .map((c) => c.trim().toUpperCase())
        .filter(Boolean);
}

/** Pure, so the gate and its test read the same arithmetic. */
export function countryAllowed(list: string[], country: unknown): boolean {
    const want = String(country ?? "").trim().toUpperCase();
    if (!want) return false;
    return list.includes(want);
}

export class MerchantAccessService {
    private get settingsRepo() {
        return AppDataSource.getRepository(PlatformSettings);
    }

    private get userRepo() {
        return AppDataSource.getRepository(User);
    }

    async allowedCountries(): Promise<string[]> {
        const settings = await this.settingsRepo.findOne({
            where: { country: ACCESS_SETTINGS_COUNTRY },
        });
        const list = parseCountryList(
            settings?.merchantCountries ?? DEFAULT_MERCHANT_COUNTRIES,
        );
        // An empty list would close selling everywhere, including Ghana, from
        // one mistyped settings field. The default stands in instead.
        return list.length > 0 ? list : parseCountryList(DEFAULT_MERCHANT_COUNTRIES);
    }

    async canSellFrom(country: unknown): Promise<boolean> {
        return countryAllowed(await this.allowedCountries(), country);
    }

    /**
     * Whether this account may list goods.
     *
     * Read from the account's own country rather than anything the request
     * carries: a header is whatever the caller typed.
     */
    async canUserSell(userId: string): Promise<boolean> {
        const user = await this.userRepo.findOne({ where: { id: userId } });
        if (!user) return false;
        return this.canSellFrom(user.country);
    }

    /** Throws the message the app shows, so every caller says the same thing. */
    async assertCanSell(userId: string): Promise<void> {
        if (await this.canUserSell(userId)) return;
        log.warn("Listing refused: selling is not open in this country", { userId });
        throw new Error(
            "Selling is not open in your country yet. Apply to sell and we will come back to you.",
        );
    }
}

export const merchantAccessService = new MerchantAccessService();
