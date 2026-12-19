import { conciergeJobVisibleTo } from "../src/services/delivery-service";
import { zipsAreNear } from "../src/config/concierge-chains";

/**
 * Epic 3's dispatch rule: who is shown a packed concierge order, and when.
 *
 * Pinned here because the failure modes are both silent. Too strict and the
 * job sits at the store going cold with no error anywhere; too loose and a
 * driver is sent across a city to a curbside bay for a job they will drop.
 */

const HEAD_START_MS = 5 * 60_000;
const released = new Date(2026, 11, 19, 12, 0, 0);
const after = (ms: number) => new Date(released.getTime() + ms);

describe("zipsAreNear", () => {
    it("counts a zip as near itself", () => {
        expect(zipsAreNear("90015", "90015")).toBe(true);
    });

    it("counts two zips in the same launch city as near", () => {
        // Hollywood and Westwood are one patch a driver works.
        expect(zipsAreNear("90028", "90024")).toBe(true);
        expect(zipsAreNear("77002", "77024")).toBe(true);
        expect(zipsAreNear("07102", "08901")).toBe(true);
    });

    it("does not count two different launch cities as near", () => {
        expect(zipsAreNear("90015", "60601")).toBe(false);
        expect(zipsAreNear("30303", "77002")).toBe(false);
    });

    it("falls back to the postal sorting area outside the launch cities", () => {
        expect(zipsAreNear("32810", "32811")).toBe(true);
        expect(zipsAreNear("32810", "33101")).toBe(false);
    });

    it("refuses anything unreadable rather than guessing", () => {
        expect(zipsAreNear(null, "90015")).toBe(false);
        expect(zipsAreNear("90015", null)).toBe(false);
        expect(zipsAreNear("", "")).toBe(false);
        expect(zipsAreNear("ABCDE", "90015")).toBe(false);
    });

    it("reads a zip+4 as its five digit zip", () => {
        expect(zipsAreNear("90015-1234", "90015")).toBe(true);
    });
});

describe("who sees a packed concierge job", () => {
    it("shows it to the store's own zip the moment it is released", () => {
        expect(conciergeJobVisibleTo("90015", "90015", released, released)).toBe(true);
    });

    it("holds it back from the wider patch during the head start", () => {
        // A driver two neighbourhoods away must not take it out from under
        // someone standing by the door.
        expect(conciergeJobVisibleTo("90028", "90015", released, after(60_000))).toBe(false);
    });

    it("opens it to the wider patch once the head start is over", () => {
        expect(conciergeJobVisibleTo("90028", "90015", released, after(HEAD_START_MS))).toBe(true);
        expect(conciergeJobVisibleTo("90028", "90015", released, after(HEAD_START_MS + 1))).toBe(true);
    });

    it("never shows it to another city, however long it waits", () => {
        // An unclaimed job is a problem, but a Chicago driver is not the fix.
        expect(conciergeJobVisibleTo("60601", "90015", released, after(HEAD_START_MS * 100)))
            .toBe(false);
    });

    it("shows nothing to a driver with no zip on file", () => {
        // Matching is by zip alone, so a driver without one cannot be placed.
        expect(conciergeJobVisibleTo(null, "90015", released, after(HEAD_START_MS))).toBe(false);
        expect(conciergeJobVisibleTo("", "90015", released, after(HEAD_START_MS))).toBe(false);
    });

    it("shows nothing for an order with no store zip", () => {
        expect(conciergeJobVisibleTo("90015", null, released, released)).toBe(false);
    });

    it("does not depend on the store having coordinates", () => {
        // The point of the whole rule: a store made from a chain and a zip
        // has no latitude or longitude, and a radius check would have hidden
        // every one of these jobs from every driver.
        expect(conciergeJobVisibleTo("90015", "90015", released, released)).toBe(true);
    });
});

describe("a boosted job skips the local head start", () => {
    const released = new Date("2026-12-19T12:00:00Z");

    it("reaches the wider patch straight away once boosted", () => {
        // Normally Westwood waits five minutes behind the store's own zip.
        expect(conciergeJobVisibleTo("90024", "90015", released, released)).toBe(false);
        // Boosted, the head start is spent: the nearest driver already passed.
        expect(conciergeJobVisibleTo("90024", "90015", released, released, true)).toBe(true);
    });

    it("still refuses a driver in another city", () => {
        // A boost raises the pay, it does not shorten the drive. Houston is
        // not going to collect a bag in Los Angeles.
        expect(conciergeJobVisibleTo("77002", "90015", released, released, true)).toBe(false);
    });

    it("still needs both zips", () => {
        expect(conciergeJobVisibleTo(null, "90015", released, released, true)).toBe(false);
        expect(conciergeJobVisibleTo("90015", null, released, released, true)).toBe(false);
    });
});
