import {
    buildDeliveryWindows,
    isWindowAcceptable,
    WINDOW_LENGTH_MINUTES,
    DEFAULT_PREP_MINUTES,
} from "../src/services/concierge-service";

/**
 * The delivery-window arithmetic is the part of concierge that can quietly
 * promise a customer something we cannot deliver, so it is pinned here. The
 * database is not involved: these functions are pure on purpose.
 */

const at = (h: number, m = 0) => new Date(2026, 11, 11, h, m, 0, 0);
const minutesBetween = (a: Date, b: Date) => (b.getTime() - a.getTime()) / 60_000;

describe("buildDeliveryWindows", () => {
    it("offers four windows", () => {
        expect(buildDeliveryWindows(at(9)).length).toBe(4);
    });

    it("makes every window exactly two hours", () => {
        for (const w of buildDeliveryWindows(at(9, 23))) {
            expect(minutesBetween(w.start, w.end)).toBe(WINDOW_LENGTH_MINUTES);
        }
    });

    it("never opens a window before the store could have it packed", () => {
        const now = at(9, 5);
        for (const w of buildDeliveryWindows(now, 90)) {
            expect(minutesBetween(now, w.start)).toBeGreaterThanOrEqual(90);
        }
    });

    it("starts windows on the hour", () => {
        for (const w of buildDeliveryWindows(at(9, 37))) {
            expect(w.start.getMinutes()).toBe(0);
            expect(w.start.getSeconds()).toBe(0);
        }
    });

    it("rounds UP, so a window never starts in the past", () => {
        // 09:05 + 90 min = 10:35, which must round to 11:00, not 10:00.
        const [first] = buildDeliveryWindows(at(9, 5), 90);
        expect(first.start.getHours()).toBe(11);
    });

    it("does not round up when the earliest time is already on the hour", () => {
        // 09:30 + 90 min = 11:00 exactly: that hour is usable as it stands.
        const [first] = buildDeliveryWindows(at(9, 30), 90);
        expect(first.start.getHours()).toBe(11);
        expect(first.start.getMinutes()).toBe(0);
    });

    it("spaces windows an hour apart, so they overlap", () => {
        // Overlapping is deliberate: a customer picks a two hour slot, and
        // consecutive starts give more choice than back-to-back blocks.
        const w = buildDeliveryWindows(at(9));
        expect(minutesBetween(w[0].start, w[1].start)).toBe(60);
    });

    it("honours a store's own prep time", () => {
        const now = at(9, 0);
        const slow = buildDeliveryWindows(now, 240)[0];
        const quick = buildDeliveryWindows(now, 30)[0];
        expect(slow.start.getTime()).toBeGreaterThan(quick.start.getTime());
        expect(minutesBetween(now, slow.start)).toBeGreaterThanOrEqual(240);
    });

    it("carries into the next day rather than wrapping", () => {
        const [first] = buildDeliveryWindows(at(23, 10), 90);
        expect(first.start.getDate()).toBe(12);
        expect(first.start.getHours()).toBe(1);
    });

    it("labels a window in words a customer can read", () => {
        const [first] = buildDeliveryWindows(at(9, 5), 90);
        expect(first.label).toBe("11:00 AM - 1:00 PM");
    });
});

describe("isWindowAcceptable", () => {
    const now = at(9, 0);
    const ok = () => {
        const [w] = buildDeliveryWindows(now, DEFAULT_PREP_MINUTES);
        return w;
    };

    it("accepts a window we just offered", () => {
        const w = ok();
        expect(isWindowAcceptable(w.start, w.end, now)).toBe(true);
    });

    it("rejects a window that is not two hours", () => {
        const w = ok();
        const wrong = new Date(w.start.getTime() + 60 * 60_000);
        expect(isWindowAcceptable(w.start, wrong, now)).toBe(false);
    });

    it("rejects a window that ends before it starts", () => {
        const w = ok();
        expect(isWindowAcceptable(w.end, w.start, now)).toBe(false);
    });

    it("rejects a window too soon for the store to pack", () => {
        const start = new Date(now.getTime() + 20 * 60_000);
        const end = new Date(start.getTime() + WINDOW_LENGTH_MINUTES * 60_000);
        expect(isWindowAcceptable(start, end, now)).toBe(false);
    });

    it("rejects a window in the past", () => {
        const start = new Date(now.getTime() - 3 * 60 * 60_000);
        const end = new Date(start.getTime() + WINDOW_LENGTH_MINUTES * 60_000);
        expect(isWindowAcceptable(start, end, now)).toBe(false);
    });

    it("gives a few minutes of grace to someone slow at checkout", () => {
        // Offered at 09:00, posted back at 09:08. Still fine.
        const w = ok();
        const later = new Date(now.getTime() + 8 * 60_000);
        expect(isWindowAcceptable(w.start, w.end, later)).toBe(true);
    });

    it("rejects an unparseable date rather than storing it", () => {
        expect(isWindowAcceptable(new Date("nonsense"), new Date(), now)).toBe(false);
    });
});

/**
 * The contact a concierge order is placed under at the store.
 *
 * Getting this wrong does not fail loudly: the store's "your order is ready"
 * message goes to the customer, nobody here hears it, and the order simply
 * never reaches a driver.
 */
describe("concierge contact", () => {
    const makeService = (row: any = null) => {
        const { ConciergeService } = require("../src/services/concierge-service");
        const svc = new ConciergeService();
        const saved: any[] = [];
        (svc as any).settingsRepo = {
            findOne: jest.fn().mockResolvedValue(row),
            create: jest.fn((d: any) => ({ ...d })),
            save: jest.fn(async (r: any) => { saved.push({ ...r }); return r; }),
        };
        return { svc, saved };
    };

    it("falls back to the shop address when nothing is configured", async () => {
        const { DEFAULT_CONCIERGE_EMAIL } = require("../src/services/concierge-service");
        expect(DEFAULT_CONCIERGE_EMAIL).toBe("orders@shopvelodash.com");
        const { svc } = makeService(null);
        expect(await svc.contact()).toEqual({ email: DEFAULT_CONCIERGE_EMAIL, phone: null });
    });

    it("reads the one global row, not whichever country was touched last", async () => {
        const { CONTACT_SETTINGS_COUNTRY } = require("../src/services/concierge-service");
        const { svc } = makeService({ conciergeContactEmail: "desk@velo", conciergeContactPhone: "+1555" });
        await svc.contact();
        expect((svc as any).settingsRepo.findOne).toHaveBeenCalledWith({
            where: { country: CONTACT_SETTINGS_COUNTRY },
        });
    });

    it("returns what is configured", async () => {
        const { svc } = makeService({ conciergeContactEmail: "desk@velo.com", conciergeContactPhone: "+15550001111" });
        expect(await svc.contact()).toEqual({ email: "desk@velo.com", phone: "+15550001111" });
    });

    it("saves a new address", async () => {
        const { svc, saved } = makeService({ conciergeContactEmail: "old@velo.com", conciergeContactPhone: null });
        const out = await svc.setContact({ email: "  orders@shopvelodash.com  " });
        expect(out.email).toBe("orders@shopvelodash.com");
        expect(saved[0].conciergeContactEmail).toBe("orders@shopvelodash.com");
    });

    it("creates the row when there is none yet", async () => {
        const { svc, saved } = makeService(null);
        await svc.setContact({ email: "orders@shopvelodash.com" });
        expect((svc as any).settingsRepo.create).toHaveBeenCalled();
        expect(saved[0].conciergeContactEmail).toBe("orders@shopvelodash.com");
    });

    it("refuses an address that is not one", async () => {
        const { svc } = makeService(null);
        for (const bad of ["", "orders", "orders@", "@velo.com", "orders velo.com", "a@b.c"]) {
            await expect(svc.setContact({ email: bad })).rejects.toThrow(/valid contact email/);
        }
    });

    it("clears the phone when it is sent empty, and leaves it alone when absent", async () => {
        const row = { conciergeContactEmail: "a@b.com", conciergeContactPhone: "+1555" };
        const { svc, saved } = makeService(row);
        await svc.setContact({ phone: "  " });
        expect(saved[0].conciergeContactPhone).toBeNull();

        const second = makeService({ conciergeContactEmail: "a@b.com", conciergeContactPhone: "+1555" });
        await second.svc.setContact({ email: "c@d.com" });
        expect(second.saved[0].conciergeContactPhone).toBe("+1555");
    });
});
