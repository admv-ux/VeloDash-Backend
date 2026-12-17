import { AppDataSource } from "../db/data-source";
import { SiteAppearance, ThemeMode } from "../models/site-appearance";
import {
    SiteSeason,
    SeasonDecoration,
    SeasonEffect,
    seasonCoversDate,
} from "../models/site-season";
import { createServiceLogger } from "../utils/logger";

const log = createServiceLogger("AppearanceService");

/** What the storefront and the app are told. Safe for anyone to read. */
export interface PublicAppearance {
    season: {
        key: string;
        name: string;
        primaryColor: string;
        secondaryColor: string;
        accentColor: string;
        headerColor: string;
        effect: SeasonEffect;
        effectIntensity: number;
        decoration: SeasonDecoration;
        bannerText: string | null;
        bannerHref: string | null;
    } | null;
    brand: {
        primary: string;
        secondary: string;
        header: string;
    };
    effectsEnabled: boolean;
    maintenance: {
        shop: boolean;
        app: boolean;
        title: string;
        message: string;
        endsAt: string | null;
    };
}

/**
 * The seasons every market starts with. Seeded once, on first boot, then
 * owned by whoever is in the admin dashboard: we never overwrite an edit.
 *
 * Windows are deliberately a few days wider than the day itself, because the
 * commercial season is what matters, not the date on the calendar.
 */
const DEFAULT_SEASONS: Array<Partial<SiteSeason>> = [
    {
        key: "new_year",
        name: "New Year",
        startMonth: 12, startDay: 27, endMonth: 1, endDay: 5,
        priority: 60,
        primaryColor: "#d4af37", secondaryColor: "#1e293b", accentColor: "#fbbf24",
        headerColor: "#0b1120",
        effect: SeasonEffect.FIREWORKS, effectIntensity: 55,
        decoration: SeasonDecoration.SPARKLE,
        // Delivery is already included for United States addresses and quoted
        // per country everywhere else, so "free delivery" as a New Year offer
        // was either old news or untrue depending on where you live.
        bannerText: "Happy New Year. Duty included on every order, delivery shown before you pay.",
    },
    {
        key: "valentines",
        name: "Valentine's Day",
        startMonth: 2, startDay: 7, endMonth: 2, endDay: 15,
        priority: 50,
        primaryColor: "#e11d48", secondaryColor: "#f43f5e", accentColor: "#fb7185",
        headerColor: "#4c0519",
        effect: SeasonEffect.HEARTS, effectIntensity: 45,
        decoration: SeasonDecoration.HEART,
        bannerText: "Valentine's gifts, duty included and delivery shown before you pay.",
    },
    {
        key: "easter",
        name: "Easter",
        startMonth: 3, startDay: 25, endMonth: 4, endDay: 15,
        priority: 40,
        primaryColor: "#8b5cf6", secondaryColor: "#f472b6", accentColor: "#fcd34d",
        headerColor: "#2e1065",
        effect: SeasonEffect.PETALS, effectIntensity: 40,
        decoration: SeasonDecoration.BUNNY_EARS,
        // Easter moves with the lunar calendar, so the window is a generous
        // approximation. Narrow it each year from the dashboard.
        bannerText: null,
    },
    {
        key: "eid",
        name: "Eid",
        enabled: false,
        startMonth: 3, startDay: 20, endMonth: 3, endDay: 31,
        priority: 70,
        primaryColor: "#059669", secondaryColor: "#d4af37", accentColor: "#34d399",
        headerColor: "#022c22",
        effect: SeasonEffect.SPARKLES, effectIntensity: 40,
        decoration: SeasonDecoration.SPARKLE,
        // Lunar, so it shifts about eleven days a year. Off by default on
        // purpose: switch it on once the dates for the year are set.
        bannerText: "Eid Mubarak from everyone at VeloDash.",
    },
    {
        key: "summer",
        name: "Summer",
        startMonth: 6, startDay: 15, endMonth: 8, endDay: 20,
        priority: 10,
        primaryColor: "#0891b2", secondaryColor: "#f59e0b", accentColor: "#22d3ee",
        headerColor: "#083344",
        effect: SeasonEffect.BUBBLES, effectIntensity: 30,
        decoration: SeasonDecoration.NONE,
        bannerText: null,
    },
    {
        key: "halloween",
        name: "Halloween",
        startMonth: 10, startDay: 24, endMonth: 11, endDay: 1,
        priority: 50,
        primaryColor: "#f97316", secondaryColor: "#7c3aed", accentColor: "#facc15",
        headerColor: "#1c1917",
        effect: SeasonEffect.BATS, effectIntensity: 45,
        decoration: SeasonDecoration.WITCH_HAT,
        bannerText: "Treats delivered. No tricks.",
    },
    {
        key: "black_friday",
        name: "Black Friday",
        startMonth: 11, startDay: 20, endMonth: 12, endDay: 2,
        priority: 80,
        primaryColor: "#facc15", secondaryColor: "#f59e0b", accentColor: "#fde047",
        headerColor: "#000000",
        effect: SeasonEffect.SPARKLES, effectIntensity: 35,
        decoration: SeasonDecoration.NONE,
        bannerText: "Black Friday is live. The lowest prices we run all year.",
    },
    {
        key: "boxing_day",
        name: "Boxing Day",
        startMonth: 12, startDay: 26, endMonth: 12, endDay: 26,
        // Above Christmas, which still covers the 26th, so the one day reads
        // as its own rather than as the tail of the week before.
        priority: 95,
        primaryColor: "#0f7b3d", secondaryColor: "#c81e3c", accentColor: "#d4af37",
        headerColor: "#0b2e1c",
        effect: SeasonEffect.SPARKLES, effectIntensity: 40,
        decoration: SeasonDecoration.NONE,
        bannerText: "Boxing Day. Spend the voucher on something you actually chose.",
    },
    {
        key: "christmas",
        name: "Christmas",
        startMonth: 12, startDay: 1, endMonth: 12, endDay: 26,
        priority: 90,
        primaryColor: "#c81e3c", secondaryColor: "#0f7b3d", accentColor: "#d4af37",
        headerColor: "#0b2e1c",
        effect: SeasonEffect.SNOW, effectIntensity: 55,
        decoration: SeasonDecoration.SANTA_HAT,
        // No delivery date. Stock ships from a supplier on an estimate we do
        // not control, and the shipping page says plainly that we will not
        // print a figure we cannot stand behind. A banner that promises one
        // anyway is the same promise, in the place most people read it.
        bannerText: "Shopping for Christmas? Order today to give your gift the best chance.",
    },
];

export class AppearanceService {
    private appearanceRepo = AppDataSource.getRepository(SiteAppearance);
    private seasonRepo = AppDataSource.getRepository(SiteSeason);

    /** Short cache: this is read on every page load of the public shop. */
    private cached: { at: number; value: PublicAppearance } | null = null;
    private static readonly CACHE_MS = 60_000;

    /** Drop the cache so an admin edit shows up on the next request. */
    invalidate() {
        this.cached = null;
    }

    /**
     * The single appearance row, created on first use.
     *
     * Racing callers can both miss and both insert, so a duplicate insert
     * falls back to re-reading rather than failing the request.
     */
    async getSettings(): Promise<SiteAppearance> {
        const existing = await this.appearanceRepo.find({ take: 1 });
        if (existing.length) return existing[0];

        try {
            return await this.appearanceRepo.save(this.appearanceRepo.create({}));
        } catch {
            const retry = await this.appearanceRepo.find({ take: 1 });
            if (retry.length) return retry[0];
            throw new Error("Could not create site appearance settings");
        }
    }

    /** Seeds the default holidays once. Never touches a season that exists. */
    async seedDefaults(): Promise<void> {
        const existing = await this.seasonRepo.find({ select: ["key"] });
        const have = new Set(existing.map((s) => s.key));
        const missing = DEFAULT_SEASONS.filter((s) => !have.has(s.key!));
        if (!missing.length) return;

        await this.seasonRepo.save(missing.map((s) => this.seasonRepo.create(s)));
        this.invalidate();
        log.info("Seeded default seasons", { count: missing.length });
    }

    async listSeasons(): Promise<SiteSeason[]> {
        return this.seasonRepo.find({
            order: { startMonth: "ASC", startDay: "ASC" },
        });
    }

    async createSeason(data: Partial<SiteSeason>): Promise<SiteSeason> {
        const saved = await this.seasonRepo.save(this.seasonRepo.create(data));
        this.invalidate();
        return saved;
    }

    async updateSeason(id: string, data: Partial<SiteSeason>): Promise<SiteSeason | null> {
        const season = await this.seasonRepo.findOneBy({ id });
        if (!season) return null;

        // The key is how a forced season is addressed, so it is not editable
        // from the generic update path.
        const { key, id: _ignored, ...rest } = data as any;
        Object.assign(season, rest);

        const saved = await this.seasonRepo.save(season);
        this.invalidate();
        return saved;
    }

    async deleteSeason(id: string): Promise<boolean> {
        const result = await this.seasonRepo.delete({ id });
        this.invalidate();
        return (result.affected ?? 0) > 0;
    }

    async updateSettings(data: Partial<SiteAppearance>): Promise<SiteAppearance> {
        const settings = await this.getSettings();
        const { id: _ignored, ...rest } = data as any;
        Object.assign(settings, rest);

        const saved = await this.appearanceRepo.save(settings);
        this.invalidate();
        return saved;
    }

    /**
     * Which season is live right now, by the rules in the dashboard.
     *
     * Date handling is deliberately UTC-free: a holiday is a calendar fact,
     * not an instant, and the server's own date is close enough for everyone
     * we ship to.
     */
    async resolveSeason(now: Date = new Date()): Promise<SiteSeason | null> {
        const settings = await this.getSettings();
        if (settings.themeMode === ThemeMode.OFF) return null;

        const seasons = await this.seasonRepo.find();

        if (settings.themeMode === ThemeMode.FORCED) {
            // A forced season ignores both its window and its enabled flag:
            // forcing it is the more specific instruction.
            return seasons.find((s) => s.key === settings.forcedSeasonKey) ?? null;
        }

        const live = seasons
            .filter((s) => s.enabled && seasonCoversDate(s, now))
            .sort((a, b) => b.priority - a.priority);

        return live[0] ?? null;
    }

    /** The public payload, cached briefly. */
    async getPublicAppearance(now: Date = new Date()): Promise<PublicAppearance> {
        if (this.cached && Date.now() - this.cached.at < AppearanceService.CACHE_MS) {
            return this.cached.value;
        }

        const settings = await this.getSettings();
        const season = await this.resolveSeason(now);

        const value: PublicAppearance = {
            season: season
                ? {
                      key: season.key,
                      name: season.name,
                      primaryColor: season.primaryColor,
                      secondaryColor: season.secondaryColor,
                      accentColor: season.accentColor,
                      headerColor: season.headerColor,
                      effect: season.effect,
                      effectIntensity: season.effectIntensity,
                      decoration: season.decoration,
                      bannerText: season.bannerText,
                      bannerHref: season.bannerHref,
                  }
                : null,
            brand: {
                primary: settings.brandPrimary,
                secondary: settings.brandSecondary,
                header: settings.brandHeader,
            },
            effectsEnabled: settings.effectsEnabled,
            maintenance: {
                shop: settings.shopMaintenance,
                app: settings.appMaintenance,
                title: settings.maintenanceTitle,
                message: settings.maintenanceMessage,
                endsAt: settings.maintenanceEndsAt
                    ? settings.maintenanceEndsAt.toISOString()
                    : null,
            },
        };

        this.cached = { at: Date.now(), value };
        return value;
    }

    /**
     * Does this request carry the bypass key?
     *
     * Compared against the stored key only when one is set, so an empty key
     * never lets everyone through.
     */
    async hasBypass(presented: string | undefined): Promise<boolean> {
        if (!presented) return false;
        const settings = await this.getSettings();
        return !!settings.maintenanceBypassKey && settings.maintenanceBypassKey === presented;
    }
}

/** One instance, so the cache is shared by every caller. */
export const appearanceService = new AppearanceService();
