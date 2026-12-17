import { AppDataSource } from "../src/db/data-source";
import {
    BasketRecoveryService,
    MAX_AGE_HOURS,
    MAX_EMAILS_PER_BASKET,
    MIN_DELAY_MINUTES,
    RECOVERY_SETTINGS_COUNTRY,
} from "../src/services/shop/basket-recovery-service";
import { ShopOrderStatus } from "../src/models/shop-order";
import { EmailService } from "../src/services/email-service";

/**
 * This is the one piece of Velo that sends unsolicited mail to a customer, so
 * the rules that stop it are pinned here: it is off until somebody turns it
 * on, it never touches a paid order, and it never sends twice.
 */

const BASE = "https://shopvelodash.com";

const settingsRepo = (row: any) => ({
    findOne: jest.fn().mockResolvedValue(row),
    save: jest.fn(async (x: any) => x),
    create: jest.fn((x: any) => ({ ...x })),
});

const order = (over: any = {}): any => ({
    id: "11111111-2222-3333-4444-555555555555",
    orderNumber: "VD-ABC123",
    email: "shopper@example.com",
    items: [{ name: "Silicone Utensil Set", quantity: 1 }],
    total: "40.99",
    currency: "USD",
    status: ShopOrderStatus.AWAITING_PAYMENT,
    paidAt: null,
    recoveryEmailSentAt: null,
    recoveryEmailCount: 0,
    createdAt: new Date("2026-12-16T10:00:00Z"),
    ...over,
});

const wire = (opts: { settings?: any; orders?: any } = {}) => {
    const orderRepo = opts.orders || {
        find: jest.fn().mockResolvedValue([]),
        findOne: jest.fn().mockResolvedValue(null),
        count: jest.fn().mockResolvedValue(0),
        save: jest.fn(async (x: any) => x),
    };
    const settings = opts.settings ?? settingsRepo(null);
    jest.spyOn(AppDataSource, "getRepository").mockImplementation(((entity: any) => {
        const name = typeof entity === "function" ? entity.name : String(entity);
        return name === "PlatformSettings" ? settings : orderRepo;
    }) as any);
    return { orderRepo, settings, service: new BasketRecoveryService() };
};

beforeEach(() => {
    jest.restoreAllMocks();
    jest.spyOn(EmailService, "sendBasketRecovery").mockResolvedValue(true);
});

describe("policy", () => {
    it("is off when no settings row exists", async () => {
        const { service } = wire();
        await expect(service.policy()).resolves.toEqual({ enabled: false, delayMinutes: 60 });
    });

    it("is off when the row exists with the switch unset", async () => {
        const { service } = wire({ settings: settingsRepo({ country: "DEFAULT" }) });
        expect((await service.policy()).enabled).toBe(false);
    });

    it("reads the admin values when the switch is on", async () => {
        const { service } = wire({
            settings: settingsRepo({
                shopBasketRecoveryEnabled: true,
                shopBasketRecoveryDelayMinutes: 120,
            }),
        });
        await expect(service.policy()).resolves.toEqual({ enabled: true, delayMinutes: 120 });
    });

    it("never waits less than the floor, whatever the column says", async () => {
        const { service } = wire({
            settings: settingsRepo({ shopBasketRecoveryEnabled: true, shopBasketRecoveryDelayMinutes: 1 }),
        });
        expect((await service.policy()).delayMinutes).toBe(MIN_DELAY_MINUTES);
    });

    it("falls back to an hour on a non numeric delay", async () => {
        const { service } = wire({
            settings: settingsRepo({ shopBasketRecoveryEnabled: true, shopBasketRecoveryDelayMinutes: "soon" }),
        });
        expect((await service.policy()).delayMinutes).toBe(60);
    });

    it("looks the row up by the DEFAULT country", async () => {
        const { service, settings } = wire({ settings: settingsRepo(null) });
        await service.policy();
        expect(settings.findOne).toHaveBeenCalledWith({
            where: { country: RECOVERY_SETTINGS_COUNTRY },
        });
    });
});

describe("setPolicy", () => {
    it("creates the row when there is not one", async () => {
        const { service, settings } = wire({ settings: settingsRepo(null) });
        await service.setPolicy({ enabled: true });
        expect(settings.create).toHaveBeenCalled();
        expect(settings.save).toHaveBeenCalled();
    });

    it("writes the switch", async () => {
        const row: any = { country: "DEFAULT", shopBasketRecoveryEnabled: false };
        const { service } = wire({ settings: settingsRepo(row) });
        await service.setPolicy({ enabled: true });
        expect(row.shopBasketRecoveryEnabled).toBe(true);
    });

    it("turns it back off", async () => {
        const row: any = { country: "DEFAULT", shopBasketRecoveryEnabled: true };
        const { service } = wire({ settings: settingsRepo(row) });
        await service.setPolicy({ enabled: false });
        expect(row.shopBasketRecoveryEnabled).toBe(false);
    });

    it("leaves the switch alone when only the delay is sent", async () => {
        const row: any = { country: "DEFAULT", shopBasketRecoveryEnabled: true };
        const { service } = wire({ settings: settingsRepo(row) });
        await service.setPolicy({ delayMinutes: 90 });
        expect(row.shopBasketRecoveryEnabled).toBe(true);
        expect(row.shopBasketRecoveryDelayMinutes).toBe(90);
    });

    it("floors a fractional delay", async () => {
        const row: any = { country: "DEFAULT" };
        const { service } = wire({ settings: settingsRepo(row) });
        await service.setPolicy({ delayMinutes: 90.7 });
        expect(row.shopBasketRecoveryDelayMinutes).toBe(90);
    });

    it.each([0, 1, MIN_DELAY_MINUTES - 1, -30, MAX_AGE_HOURS * 60 + 1, NaN])(
        "refuses a delay of %p",
        async (bad) => {
            const { service } = wire({ settings: settingsRepo({ country: "DEFAULT" }) });
            await expect(service.setPolicy({ delayMinutes: bad as any })).rejects.toThrow(/Delay must be/);
        },
    );

    it("accepts the boundaries", async () => {
        const row: any = { country: "DEFAULT" };
        const { service } = wire({ settings: settingsRepo(row) });
        await service.setPolicy({ delayMinutes: MIN_DELAY_MINUTES });
        expect(row.shopBasketRecoveryDelayMinutes).toBe(MIN_DELAY_MINUTES);
        await service.setPolicy({ delayMinutes: MAX_AGE_HOURS * 60 });
        expect(row.shopBasketRecoveryDelayMinutes).toBe(MAX_AGE_HOURS * 60);
    });
});

describe("pending", () => {
    it("asks only for unpaid, unmailed baskets inside the window", async () => {
        const { service, orderRepo } = wire();
        const now = new Date("2026-12-16T12:00:00Z");
        await service.pending(60, now);
        const where = orderRepo.find.mock.calls[0][0].where;
        expect(where.status).toBe(ShopOrderStatus.AWAITING_PAYMENT);
        expect(where.paidAt).toBeDefined();
        expect(where.recoveryEmailSentAt).toBeDefined();
        expect(where.email).toBeDefined();
        // Between(oldest, newest): 72 hours back to one hour ago.
        const [oldest, newest] = where.createdAt.value;
        expect(newest.toISOString()).toBe("2026-12-16T11:00:00.000Z");
        expect(oldest.toISOString()).toBe("2026-12-13T12:00:00.000Z");
    });

    it("takes the oldest first and caps the batch", async () => {
        const { service, orderRepo } = wire();
        await service.pending(60, new Date("2026-12-16T12:00:00Z"));
        const args = orderRepo.find.mock.calls[0][0];
        expect(args.order).toEqual({ createdAt: "ASC" });
        expect(args.take).toBe(100);
    });
});

describe("sendOne", () => {
    const repoFor = (row: any) => ({
        find: jest.fn().mockResolvedValue([]),
        findOne: jest.fn().mockResolvedValue(row),
        count: jest.fn().mockResolvedValue(0),
        save: jest.fn(async (x: any) => x),
    });

    it("sends, and records the attempt before sending", async () => {
        const row = order();
        const { service } = wire({ orders: repoFor(row) });
        await expect(service.sendOne(row, BASE)).resolves.toBe(true);
        expect(row.recoveryEmailSentAt).toBeInstanceOf(Date);
        expect(row.recoveryEmailCount).toBe(1);
        expect(EmailService.sendBasketRecovery).toHaveBeenCalledTimes(1);
    });

    it("links the shopper straight at their own order", async () => {
        const row = order();
        const { service } = wire({ orders: repoFor(row) });
        await service.sendOne(row, `${BASE}/`);
        const arg = (EmailService.sendBasketRecovery as jest.Mock).mock.calls[0][0];
        expect(arg.resumeUrl).toBe(`${BASE}/order/${row.id}`);
        expect(arg.to).toBe("shopper@example.com");
        expect(arg.total).toBe("40.99");
        expect(arg.itemNames).toEqual(["Silicone Utensil Set"]);
    });

    it("re-reads the row and refuses one that was paid in the meantime", async () => {
        const stale = order();
        const fresh = order({ status: ShopOrderStatus.PAID, paidAt: new Date() });
        const { service } = wire({ orders: repoFor(fresh) });
        await expect(service.sendOne(stale, BASE)).resolves.toBe(false);
        expect(EmailService.sendBasketRecovery).not.toHaveBeenCalled();
    });

    it("refuses an order that has paidAt set but a stale status", async () => {
        const { service } = wire({ orders: repoFor(order({ paidAt: new Date() })) });
        await expect(service.sendOne(order(), BASE)).resolves.toBe(false);
        expect(EmailService.sendBasketRecovery).not.toHaveBeenCalled();
    });

    it("never sends a second time", async () => {
        const { service } = wire({
            orders: repoFor(order({ recoveryEmailCount: MAX_EMAILS_PER_BASKET })),
        });
        await expect(service.sendOne(order(), BASE)).resolves.toBe(false);
        expect(EmailService.sendBasketRecovery).not.toHaveBeenCalled();
    });

    it("refuses a row with no email", async () => {
        const { service } = wire({ orders: repoFor(order({ email: "" })) });
        await expect(service.sendOne(order(), BASE)).resolves.toBe(false);
    });

    it("refuses a row that has vanished", async () => {
        const { service } = wire({ orders: repoFor(null) });
        await expect(service.sendOne(order(), BASE)).resolves.toBe(false);
    });

    it("drops nameless lines rather than mailing a blank bullet", async () => {
        const row = order({ items: [{ name: "  " }, { name: "Real item" }, {}] });
        const { service } = wire({ orders: repoFor(row) });
        await service.sendOne(row, BASE);
        const arg = (EmailService.sendBasketRecovery as jest.Mock).mock.calls[0][0];
        expect(arg.itemNames).toEqual(["Real item"]);
    });

    it("reports false when the mailer says it did not send", async () => {
        (EmailService.sendBasketRecovery as jest.Mock).mockResolvedValue(false);
        const row = order();
        const { service } = wire({ orders: repoFor(row) });
        await expect(service.sendOne(row, BASE)).resolves.toBe(false);
        // Still claimed, so a failing mailer cannot be retried on every tick.
        expect(row.recoveryEmailSentAt).toBeInstanceOf(Date);
    });
});

describe("runOnce", () => {
    it("does nothing while the switch is off", async () => {
        const { service, orderRepo } = wire({ settings: settingsRepo({ shopBasketRecoveryEnabled: false }) });
        await expect(service.runOnce(BASE)).resolves.toEqual({
            considered: 0,
            sent: 0,
            skipped: "switched off",
        });
        expect(orderRepo.find).not.toHaveBeenCalled();
        expect(EmailService.sendBasketRecovery).not.toHaveBeenCalled();
    });

    it("sends for each basket once the switch is on", async () => {
        const rows = [order({ id: "a" }), order({ id: "b" })];
        const orders: any = {
            find: jest.fn().mockResolvedValue(rows),
            findOne: jest.fn(async ({ where }: any) => rows.find((r) => r.id === where.id)),
            count: jest.fn().mockResolvedValue(0),
            save: jest.fn(async (x: any) => x),
        };
        const { service } = wire({
            settings: settingsRepo({ shopBasketRecoveryEnabled: true, shopBasketRecoveryDelayMinutes: 60 }),
            orders,
        });
        await expect(service.runOnce(BASE)).resolves.toEqual({ considered: 2, sent: 2, skipped: "" });
    });

    it("carries on after one basket throws", async () => {
        const rows = [order({ id: "a" }), order({ id: "b" })];
        const orders: any = {
            find: jest.fn().mockResolvedValue(rows),
            findOne: jest.fn(async ({ where }: any) => rows.find((r) => r.id === where.id)),
            count: jest.fn().mockResolvedValue(0),
            save: jest.fn(async (x: any) => x),
        };
        (EmailService.sendBasketRecovery as jest.Mock)
            .mockRejectedValueOnce(new Error("smtp down"))
            .mockResolvedValueOnce(true);
        const { service } = wire({
            settings: settingsRepo({ shopBasketRecoveryEnabled: true }),
            orders,
        });
        await expect(service.runOnce(BASE)).resolves.toEqual({ considered: 2, sent: 1, skipped: "" });
    });
});

describe("stats", () => {
    it("reports a recovery rate without dividing by zero", async () => {
        const orders: any = {
            find: jest.fn().mockResolvedValue([]),
            findOne: jest.fn().mockResolvedValue(null),
            count: jest.fn().mockResolvedValue(0),
            save: jest.fn(async (x: any) => x),
        };
        const { service } = wire({ orders });
        const out = await service.stats();
        expect(out.recoveryRate).toBe(0);
        expect(out.policy.enabled).toBe(false);
    });

    it("computes the rate from recovered over emailed", async () => {
        const counts = [40, 10, 3, 60];
        let i = 0;
        const orders: any = {
            find: jest.fn().mockResolvedValue([]),
            findOne: jest.fn().mockResolvedValue(null),
            count: jest.fn(async () => counts[i++]),
            save: jest.fn(async (x: any) => x),
        };
        const { service } = wire({ orders });
        const out = await service.stats();
        expect(out.abandoned).toBe(40);
        expect(out.emailed).toBe(10);
        expect(out.recovered).toBe(3);
        expect(out.paid).toBe(60);
        expect(out.recoveryRate).toBe(30);
    });
});
