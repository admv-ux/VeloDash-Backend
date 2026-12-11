import { Request, Response } from "express";
import { appearanceService } from "../services/appearance-service";
import { SeasonDecoration, SeasonEffect } from "../models/site-season";
import { ThemeMode } from "../models/site-appearance";
import { createServiceLogger } from "../utils/logger";

const log = createServiceLogger("AppearanceController");

const HEX = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;

/** Month/day pairs that cannot exist, so a typo cannot create a dead season. */
const DAYS_IN_MONTH = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

function badWindow(body: any): string | null {
    const fields = ["startMonth", "startDay", "endMonth", "endDay"];
    for (const f of fields) {
        if (body[f] === undefined) continue;
        if (!Number.isInteger(body[f])) return `${f} must be a whole number`;
    }
    for (const [m, d] of [
        ["startMonth", "startDay"],
        ["endMonth", "endDay"],
    ]) {
        const month = body[m];
        const day = body[d];
        if (month === undefined && day === undefined) continue;
        if (month < 1 || month > 12) return `${m} must be 1-12`;
        // February is allowed 29 so a leap-year window is expressible.
        if (day < 1 || day > DAYS_IN_MONTH[month - 1]) {
            return `${d} must be 1-${DAYS_IN_MONTH[month - 1]} for month ${month}`;
        }
    }
    return null;
}

function badColors(body: any): string | null {
    for (const f of [
        "primaryColor", "secondaryColor", "accentColor", "headerColor",
        "brandPrimary", "brandSecondary", "brandHeader",
    ]) {
        if (body[f] !== undefined && !HEX.test(String(body[f]))) {
            return `${f} must be a hex colour such as #c81e3c`;
        }
    }
    return null;
}

export class AppearanceController {
    // ════════════════════════════════════════════════════════════════
    //  PUBLIC
    // ════════════════════════════════════════════════════════════════

    /**
     * What the storefront and the app need to dress themselves.
     *
     * Open on purpose: it is the palette of a public shop. It carries no
     * bypass key and no admin-only field.
     */
    getPublicAppearance = async (_req: Request, res: Response) => {
        try {
            const appearance = await appearanceService.getPublicAppearance();
            // Briefly cacheable at the edge, but it must go stale quickly:
            // this is also how maintenance mode reaches a browser.
            res.setHeader("Cache-Control", "public, max-age=60");
            return res.json(appearance);
        } catch (error) {
            log.error("Error resolving appearance", { error: (error as Error).message });
            // A theme is decoration. If it cannot be resolved the shop should
            // still open, plain, rather than fail.
            return res.json({
                season: null,
                brand: { primary: "#a216d4", secondary: "#e4504c", header: "#0f172a" },
                effectsEnabled: false,
                maintenance: { shop: false, app: false, title: "", message: "", endsAt: null },
            });
        }
    };

    // ════════════════════════════════════════════════════════════════
    //  ADMIN
    // ════════════════════════════════════════════════════════════════

    getSettings = async (_req: Request, res: Response) => {
        try {
            const [settings, seasons] = await Promise.all([
                appearanceService.getSettings(),
                appearanceService.listSeasons(),
            ]);
            const active = await appearanceService.resolveSeason();
            return res.json({
                settings,
                seasons,
                activeSeasonKey: active?.key ?? null,
                options: {
                    themeModes: Object.values(ThemeMode),
                    effects: Object.values(SeasonEffect),
                    decorations: Object.values(SeasonDecoration),
                },
            });
        } catch (error) {
            log.error("Error getting appearance settings", { error: (error as Error).message });
            return res.status(500).json({ message: "Internal server error" });
        }
    };

    updateSettings = async (req: Request, res: Response) => {
        try {
            const colorError = badColors(req.body);
            if (colorError) return res.status(400).json({ message: colorError });

            if (req.body.themeMode && !Object.values(ThemeMode).includes(req.body.themeMode)) {
                return res.status(400).json({ message: "Unknown themeMode" });
            }

            // Forcing a season that does not exist would silently fall back to
            // no theme at all, which looks like the feature is broken.
            if (req.body.themeMode === ThemeMode.FORCED) {
                const seasons = await appearanceService.listSeasons();
                if (!seasons.some((s) => s.key === req.body.forcedSeasonKey)) {
                    return res.status(400).json({ message: "forcedSeasonKey does not match a season" });
                }
            }

            const settings = await appearanceService.updateSettings(req.body);
            return res.json({ message: "Appearance updated", settings });
        } catch (error) {
            log.error("Error updating appearance", { error: (error as Error).message });
            return res.status(500).json({ message: "Internal server error" });
        }
    };

    listSeasons = async (_req: Request, res: Response) => {
        try {
            return res.json({ seasons: await appearanceService.listSeasons() });
        } catch (error) {
            log.error("Error listing seasons", { error: (error as Error).message });
            return res.status(500).json({ message: "Internal server error" });
        }
    };

    createSeason = async (req: Request, res: Response) => {
        try {
            const { key, name } = req.body;
            if (!key || !/^[a-z0-9_]{2,40}$/.test(key)) {
                return res.status(400).json({
                    message: "key is required: lowercase letters, numbers and underscores",
                });
            }
            if (!name) return res.status(400).json({ message: "name is required" });

            const windowError = badWindow(req.body);
            if (windowError) return res.status(400).json({ message: windowError });
            const colorError = badColors(req.body);
            if (colorError) return res.status(400).json({ message: colorError });

            const existing = await appearanceService.listSeasons();
            if (existing.some((s) => s.key === key)) {
                return res.status(409).json({ message: `A season with key "${key}" already exists` });
            }

            const season = await appearanceService.createSeason(req.body);
            return res.status(201).json({ message: "Season created", season });
        } catch (error) {
            log.error("Error creating season", { error: (error as Error).message });
            return res.status(500).json({ message: "Internal server error" });
        }
    };

    updateSeason = async (req: Request, res: Response) => {
        try {
            const windowError = badWindow(req.body);
            if (windowError) return res.status(400).json({ message: windowError });
            const colorError = badColors(req.body);
            if (colorError) return res.status(400).json({ message: colorError });

            const season = await appearanceService.updateSeason(req.params.id, req.body);
            if (!season) return res.status(404).json({ message: "Season not found" });
            return res.json({ message: "Season updated", season });
        } catch (error) {
            log.error("Error updating season", { error: (error as Error).message });
            return res.status(500).json({ message: "Internal server error" });
        }
    };

    deleteSeason = async (req: Request, res: Response) => {
        try {
            const settings = await appearanceService.getSettings();
            const seasons = await appearanceService.listSeasons();
            const target = seasons.find((s) => s.id === req.params.id);
            if (!target) return res.status(404).json({ message: "Season not found" });

            // Deleting the season the site is currently forced into would leave
            // the theme pointing at nothing.
            if (settings.themeMode === ThemeMode.FORCED && settings.forcedSeasonKey === target.key) {
                return res.status(409).json({
                    message: "This season is currently forced. Switch the theme mode first.",
                });
            }

            await appearanceService.deleteSeason(req.params.id);
            return res.json({ message: "Season deleted" });
        } catch (error) {
            log.error("Error deleting season", { error: (error as Error).message });
            return res.status(500).json({ message: "Internal server error" });
        }
    };

    /** Seeds the default holiday set on demand, for a market starting fresh. */
    seedDefaults = async (_req: Request, res: Response) => {
        try {
            await appearanceService.seedDefaults();
            return res.json({ message: "Defaults seeded", seasons: await appearanceService.listSeasons() });
        } catch (error) {
            log.error("Error seeding seasons", { error: (error as Error).message });
            return res.status(500).json({ message: "Internal server error" });
        }
    };
}
