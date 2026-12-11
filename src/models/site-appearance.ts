import {
    Entity,
    PrimaryGeneratedColumn,
    Column,
    UpdateDateColumn,
} from "typeorm";

export enum ThemeMode {
    /** Let the calendar decide, from the enabled seasons. */
    AUTO = "auto",
    /** No season, ever. The plain brand palette. */
    OFF = "off",
    /** Run `forcedSeasonKey` regardless of the date, for previewing. */
    FORCED = "forced",
}

/**
 * Global look of the public surfaces, and the kill switch for them.
 *
 * One row. Deliberately not part of `platform_settings`, which is keyed by
 * country because it holds money: a holiday theme is not money, and the
 * storefront sells into 27 countries from one set of pages.
 */
@Entity("site_appearance")
export class SiteAppearance {
    @PrimaryGeneratedColumn("uuid")
    id: string;

    // ── Theme ───────────────────────────────────────────────────────

    @Column({ type: "enum", enum: ThemeMode, default: ThemeMode.AUTO })
    themeMode: ThemeMode;

    @Column({ type: "varchar", length: 40, nullable: true })
    forcedSeasonKey: string | null;

    /**
     * Master switch for the animated layer. The palette and the decoration
     * still apply: this only stops things moving, for a market on slow
     * devices. A visitor who asks for reduced motion is honoured separately
     * and unconditionally, in the browser.
     */
    @Column({ type: "boolean", default: true })
    effectsEnabled: boolean;

    // ── Brand palette (what a season overrides) ─────────────────────
    // Defaults are the app's own tokens, from VeloHUB/constants/colors.ts,
    // so the storefront and the phone agree out of the box.

    @Column({ type: "varchar", length: 9, default: "#a216d4" })
    brandPrimary: string;

    @Column({ type: "varchar", length: 9, default: "#e4504c" })
    brandSecondary: string;

    @Column({ type: "varchar", length: 9, default: "#0f172a" })
    brandHeader: string;

    // ── Maintenance ─────────────────────────────────────────────────
    // Split per surface: taking the shop down for a catalogue reload must
    // not stop a driver mid-delivery.

    @Column({ type: "boolean", default: false })
    shopMaintenance: boolean;

    @Column({ type: "boolean", default: false })
    appMaintenance: boolean;

    @Column({ type: "varchar", length: 120, default: "We will be right back" })
    maintenanceTitle: string;

    @Column({
        type: "text",
        default: "VeloDash is down for a short piece of planned work. Nothing in your basket is lost.",
    })
    maintenanceMessage: string;

    /** Shown as "back by ...". Null means we are not promising a time. */
    @Column({ type: "timestamptz", nullable: true })
    maintenanceEndsAt: Date | null;

    /**
     * Shared secret that bypasses maintenance, so the team can check the fix
     * before letting the public back in. Sent as ?preview=<key> or the
     * x-maintenance-bypass header.
     */
    @Column({ type: "varchar", length: 64, nullable: true })
    maintenanceBypassKey: string | null;

    @UpdateDateColumn()
    updatedAt: Date;
}
