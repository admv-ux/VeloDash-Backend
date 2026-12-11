import {
    Entity,
    PrimaryGeneratedColumn,
    Column,
    CreateDateColumn,
    UpdateDateColumn,
} from "typeorm";

/**
 * Decoration drawn over the VELO wordmark while a season is live.
 *
 * The logo is rendered as an alpha mask over a gradient built from this row's
 * colours, so a season never needs its own logo file. The decoration is an
 * extra SVG laid on top of that mark.
 */
export enum SeasonDecoration {
    NONE = "none",
    SANTA_HAT = "santa_hat",
    PARTY_HAT = "party_hat",
    WITCH_HAT = "witch_hat",
    BUNNY_EARS = "bunny_ears",
    HEART = "heart",
    CROWN = "crown",
    FLOWER = "flower",
    PUMPKIN = "pumpkin",
    SPARKLE = "sparkle",
}

/** The ambient animation layered behind the page. */
export enum SeasonEffect {
    NONE = "none",
    SNOW = "snow",
    CONFETTI = "confetti",
    HEARTS = "hearts",
    FIREWORKS = "fireworks",
    LEAVES = "leaves",
    PETALS = "petals",
    BATS = "bats",
    SPARKLES = "sparkles",
    BUBBLES = "bubbles",
}

/**
 * One commercial holiday the storefront and the app can dress up for.
 *
 * Rows are fully editable from the admin dashboard, so a market can add a
 * holiday we have never heard of without a deploy. The window is stored as
 * month/day rather than full dates because these recur every year.
 */
@Entity("site_seasons")
export class SiteSeason {
    @PrimaryGeneratedColumn("uuid")
    id: string;

    /** Stable machine name, e.g. "christmas". Used to force a season. */
    @Column({ type: "varchar", length: 40, unique: true })
    key: string;

    @Column({ type: "varchar", length: 60 })
    name: string;

    @Column({ type: "boolean", default: true })
    enabled: boolean;

    // ── Recurring window (inclusive, 1-based) ───────────────────────
    // A window whose end falls before its start wraps the new year, which
    // is how Christmas runs 1 December to 6 January.

    @Column({ type: "smallint" })
    startMonth: number;

    @Column({ type: "smallint" })
    startDay: number;

    @Column({ type: "smallint" })
    endMonth: number;

    @Column({ type: "smallint" })
    endDay: number;

    /** Highest wins when two windows overlap. */
    @Column({ type: "int", default: 0 })
    priority: number;

    // ── Palette ─────────────────────────────────────────────────────

    @Column({ type: "varchar", length: 9 })
    primaryColor: string;

    @Column({ type: "varchar", length: 9 })
    secondaryColor: string;

    @Column({ type: "varchar", length: 9 })
    accentColor: string;

    /** Header background. Kept separate so a light season can keep dark chrome. */
    @Column({ type: "varchar", length: 9, default: "#0f172a" })
    headerColor: string;

    // ── Dressing ────────────────────────────────────────────────────

    @Column({ type: "enum", enum: SeasonEffect, default: SeasonEffect.NONE })
    effect: SeasonEffect;

    /** 0-100. Drives particle count, so a market can tone an effect down. */
    @Column({ type: "smallint", default: 50 })
    effectIntensity: number;

    @Column({ type: "enum", enum: SeasonDecoration, default: SeasonDecoration.NONE })
    decoration: SeasonDecoration;

    /** Strip above the header. Null or empty hides it. */
    @Column({ type: "varchar", length: 160, nullable: true })
    bannerText: string | null;

    /** Where the banner links, if anywhere. */
    @Column({ type: "varchar", length: 200, nullable: true })
    bannerHref: string | null;

    @CreateDateColumn()
    createdAt: Date;

    @UpdateDateColumn()
    updatedAt: Date;
}

/**
 * Is `date` inside this season's recurring window?
 *
 * Compared as month*100+day so a wrapping window (Dec to Jan) is one
 * comparison rather than a special case per field.
 */
export function seasonCoversDate(season: SiteSeason, date: Date): boolean {
    const at = (date.getMonth() + 1) * 100 + date.getDate();
    const from = season.startMonth * 100 + season.startDay;
    const to = season.endMonth * 100 + season.endDay;
    return from <= to ? at >= from && at <= to : at >= from || at <= to;
}
