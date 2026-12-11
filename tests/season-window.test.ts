import { SiteSeason, seasonCoversDate } from "../src/models/site-season";

/**
 * The season window is the only real logic in the appearance feature, and the
 * case that matters is Christmas: its window runs across the new year, so a
 * naive "start <= today <= end" comparison shows no theme at all for the whole
 * of December.
 */

const season = (
    startMonth: number,
    startDay: number,
    endMonth: number,
    endDay: number,
): SiteSeason =>
    ({ startMonth, startDay, endMonth, endDay }) as SiteSeason;

/** Local-time construction, because a season is a calendar fact. */
const on = (month: number, day: number) => new Date(2026, month - 1, day, 12, 0, 0);

describe("seasonCoversDate", () => {
    describe("a window inside one year", () => {
        const halloween = season(10, 24, 11, 1);

        it("covers the first day", () => {
            expect(seasonCoversDate(halloween, on(10, 24))).toBe(true);
        });

        it("covers the last day", () => {
            expect(seasonCoversDate(halloween, on(11, 1))).toBe(true);
        });

        it("covers a day in the middle", () => {
            expect(seasonCoversDate(halloween, on(10, 31))).toBe(true);
        });

        it("excludes the day before it opens", () => {
            expect(seasonCoversDate(halloween, on(10, 23))).toBe(false);
        });

        it("excludes the day after it closes", () => {
            expect(seasonCoversDate(halloween, on(11, 2))).toBe(false);
        });

        it("excludes the far side of the year", () => {
            expect(seasonCoversDate(halloween, on(4, 15))).toBe(false);
        });
    });

    describe("a window that wraps the new year", () => {
        // New Year: 27 December to 5 January.
        const newYear = season(12, 27, 1, 5);

        it("covers the December side", () => {
            expect(seasonCoversDate(newYear, on(12, 27))).toBe(true);
            expect(seasonCoversDate(newYear, on(12, 31))).toBe(true);
        });

        it("covers the January side", () => {
            expect(seasonCoversDate(newYear, on(1, 1))).toBe(true);
            expect(seasonCoversDate(newYear, on(1, 5))).toBe(true);
        });

        it("excludes the gap in between", () => {
            expect(seasonCoversDate(newYear, on(1, 6))).toBe(false);
            expect(seasonCoversDate(newYear, on(6, 15))).toBe(false);
            expect(seasonCoversDate(newYear, on(12, 26))).toBe(false);
        });
    });

    describe("Christmas as configured", () => {
        const christmas = season(12, 1, 12, 26);

        it("is live through December", () => {
            expect(seasonCoversDate(christmas, on(12, 1))).toBe(true);
            expect(seasonCoversDate(christmas, on(12, 11))).toBe(true);
            expect(seasonCoversDate(christmas, on(12, 25))).toBe(true);
            expect(seasonCoversDate(christmas, on(12, 26))).toBe(true);
        });

        it("is over on Boxing Day + 1", () => {
            expect(seasonCoversDate(christmas, on(12, 27))).toBe(false);
        });

        it("has not started in November", () => {
            expect(seasonCoversDate(christmas, on(11, 30))).toBe(false);
        });
    });

    describe("a single-day window", () => {
        const oneDay = season(7, 4, 7, 4);

        it("covers only that day", () => {
            expect(seasonCoversDate(oneDay, on(7, 4))).toBe(true);
            expect(seasonCoversDate(oneDay, on(7, 3))).toBe(false);
            expect(seasonCoversDate(oneDay, on(7, 5))).toBe(false);
        });
    });

    describe("29 February", () => {
        // Stored as month/day, so a leap day must not throw off a window that
        // spans it in a non-leap year.
        const feb = season(2, 7, 2, 29);

        it("covers 28 February in a non-leap year", () => {
            expect(seasonCoversDate(feb, new Date(2027, 1, 28, 12))).toBe(true);
        });

        it("covers 29 February in a leap year", () => {
            expect(seasonCoversDate(feb, new Date(2028, 1, 29, 12))).toBe(true);
        });
    });
});
