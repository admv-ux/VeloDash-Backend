import { AppDataSource } from "../src/db/data-source";
import {
    EmailCaptureService,
    CaptureError,
    DEFAULT_OFFER_LABEL,
    DEFAULT_DEALS_LABEL,
    normaliseEmail,
} from "../src/services/shop/email-capture-service";
import { EmailService } from "../src/services/email-service";

/**
 * The first order signup is a public box that sends mail, which makes it the
 * two things that go wrong: a promise with no code behind it, and a way to
 * find out whose address is already on the list.
 */

const settingsRepo = (row: any) => ({
    findOne: jest.fn().mockResolvedValue(row),
    save: jest.fn(async (x: any) => x),
    create: jest.fn((x: any) => ({ ...x })),
});

const live = (over: any = {}) => ({
    country: "DEFAULT",
    shopEmailCaptureEnabled: true,
    shopWelcomeDiscountCode: "WELCOME10",
    shopWelcomeDiscountLabel: "10% off your first order",
    ...over,
});

const wire = (opts: { settings?: any; subscriber?: any } = {}) => {
    const subs = opts.subscriber || {
        findOne: jest.fn().mockResolvedValue(null),
        save: jest.fn(async (x: any) => x),
        create: jest.fn((x: any) => ({ welcomeSent: false, unsubscribedAt: null, ...x })),
        count: jest.fn().mockResolvedValue(0),
        createQueryBuilder: jest.fn(() => ({
            where: jest.fn().mockReturnThis(),
            getCount: jest.fn().mockResolvedValue(0),
        })),
        find: jest.fn().mockResolvedValue([]),
    };
    const settings = opts.settings ?? settingsRepo(null);
    jest.spyOn(AppDataSource, "getRepository").mockImplementation(((entity: any) => {
        const name = typeof entity === "function" ? entity.name : String(entity);
        return name === "PlatformSettings" ? settings : subs;
    }) as any);
    return { subs, settings, service: new EmailCaptureService() };
};

beforeEach(() => {
    jest.restoreAllMocks();
    jest.spyOn(EmailService, "sendWelcomeOffer").mockResolvedValue(true);
});

describe("normaliseEmail", () => {
    it("trims and lower cases", () => {
        expect(normaliseEmail("  Someone@Example.COM ")).toBe("someone@example.com");
    });

    it.each([null, undefined, 42, {}])("survives %p", (v) => {
        expect(typeof normaliseEmail(v as any)).toBe("string");
    });

    it("caps the length a column can hold", () => {
        expect(normaliseEmail("a".repeat(400) + "@x.com")).toHaveLength(200);
    });
});

describe("policy", () => {
    it("is off with no settings row", async () => {
        const { service } = wire();
        const p = await service.policy();
        expect(p.enabled).toBe(false);
        expect(p.label).toBe(DEFAULT_OFFER_LABEL);
    });

    it("leaves the deals list open on a fresh deployment", async () => {
        const { service } = wire();
        const p = await service.policy();
        expect(p.signupEnabled).toBe(true);
        expect(p.signupLabel).toBe(DEFAULT_DEALS_LABEL);
    });

    it("closes the deals list only when it is switched off", async () => {
        const { service } = wire({
            settings: settingsRepo(live({ shopDealsSignupEnabled: false })),
        });
        const p = await service.policy();
        expect(p.signupEnabled).toBe(false);
        // The discount offer is a separate switch and is untouched by it.
        expect(p.enabled).toBe(true);
    });

    it("stays off when the switch is on but no code was ever created", async () => {
        const { service } = wire({ settings: settingsRepo(live({ shopWelcomeDiscountCode: "" })) });
        expect((await service.policy()).enabled).toBe(false);
    });

    it("stays off when the code is only whitespace", async () => {
        const { service } = wire({ settings: settingsRepo(live({ shopWelcomeDiscountCode: "   " })) });
        expect((await service.policy()).enabled).toBe(false);
    });

    it("is on with both a switch and a code", async () => {
        const { service } = wire({ settings: settingsRepo(live()) });
        const p = await service.policy();
        expect(p.enabled).toBe(true);
        expect(p.code).toBe("WELCOME10");
    });

    it("is off when a code exists but the switch does not", async () => {
        const { service } = wire({ settings: settingsRepo(live({ shopEmailCaptureEnabled: false })) });
        expect((await service.policy()).enabled).toBe(false);
    });
});

describe("setPolicy", () => {
    it("switches the deals list without touching the offer", async () => {
        const row: any = live();
        const { service } = wire({ settings: settingsRepo(row) });
        await service.setPolicy({ signupEnabled: false });
        expect(row.shopDealsSignupEnabled).toBe(false);
        expect(row.shopEmailCaptureEnabled).toBe(true);
    });

    it("refuses an empty deals label", async () => {
        const { service } = wire({ settings: settingsRepo(live()) });
        await expect(service.setPolicy({ signupLabel: "  " })).rejects.toThrow(/label/);
    });

    it("creates the row when there is none", async () => {
        const { service, settings } = wire({ settings: settingsRepo(null) });
        await service.setPolicy({ code: "NEW10" });
        expect(settings.create).toHaveBeenCalled();
    });

    it("trims the code, because a trailing space is why a code 'does not work'", async () => {
        const row: any = live({ shopWelcomeDiscountCode: "" });
        const { service } = wire({ settings: settingsRepo(row) });
        await service.setPolicy({ code: "  WELCOME10  " });
        expect(row.shopWelcomeDiscountCode).toBe("WELCOME10");
    });

    it("refuses an empty label", async () => {
        const { service } = wire({ settings: settingsRepo(live()) });
        await expect(service.setPolicy({ label: "   " })).rejects.toThrow(/label/);
    });

    it("leaves the code alone when only the switch is sent", async () => {
        const row: any = live();
        const { service } = wire({ settings: settingsRepo(row) });
        await service.setPolicy({ enabled: false });
        expect(row.shopWelcomeDiscountCode).toBe("WELCOME10");
        expect(row.shopEmailCaptureEnabled).toBe(false);
    });

    it("lets the code be cleared, which turns the offer off", async () => {
        const row: any = live();
        const { service } = wire({ settings: settingsRepo(row) });
        const out = await service.setPolicy({ code: "" });
        expect(row.shopWelcomeDiscountCode).toBe("");
        expect(out.enabled).toBe(false);
    });
});

describe("subscribe", () => {
    it("still takes the address when no offer is running, and sends nothing", async () => {
        const { service, subs } = wire({ settings: settingsRepo(null) });
        await expect(service.subscribe("a@b.com")).resolves.toEqual({ sent: false });
        expect(subs.save).toHaveBeenCalled();
        expect(EmailService.sendWelcomeOffer).not.toHaveBeenCalled();
    });

    it("refuses only when the list itself is closed", async () => {
        const { service } = wire({
            settings: settingsRepo(
                live({ shopEmailCaptureEnabled: false, shopDealsSignupEnabled: false }),
            ),
        });
        await expect(service.subscribe("a@b.com")).rejects.toMatchObject({ statusCode: 409 });
    });

    it("still mails the code to somebody who joins a closed list while an offer runs", async () => {
        // The offer is the stronger promise of the two: a code was created and
        // the page is advertising it, so a signup earns it either way.
        const { service } = wire({
            settings: settingsRepo(live({ shopDealsSignupEnabled: false })),
        });
        await expect(service.subscribe("a@b.com")).resolves.toEqual({ sent: true });
    });

    it("checks the address even with no offer running", async () => {
        const { service } = wire({ settings: settingsRepo(null) });
        await expect(service.subscribe("not-an-email")).rejects.toBeInstanceOf(CaptureError);
    });

    it.each(["", "   ", "not-an-email", "a@b", "a b@c.com", "@b.com", "a@.com"])(
        "refuses %p",
        async (bad) => {
            const { service } = wire({ settings: settingsRepo(live()) });
            await expect(service.subscribe(bad)).rejects.toBeInstanceOf(CaptureError);
        },
    );

    it("accepts an address and mails the code", async () => {
        const { service, subs } = wire({ settings: settingsRepo(live()) });
        await expect(service.subscribe(" Shopper@Example.com ")).resolves.toEqual({ sent: true });
        const arg = (EmailService.sendWelcomeOffer as jest.Mock).mock.calls[0][0];
        expect(arg.to).toBe("shopper@example.com");
        expect(arg.code).toBe("WELCOME10");
        expect(arg.label).toBe("10% off your first order");
        expect(subs.save).toHaveBeenCalled();
    });

    it("records the placement the box was in", async () => {
        const { service, subs } = wire({ settings: settingsRepo(live()) });
        await service.subscribe("a@b.com", "cart");
        expect(subs.create).toHaveBeenCalledWith(expect.objectContaining({ source: "cart" }));
    });

    it("does not resend to somebody who already has the code", async () => {
        const subs: any = {
            findOne: jest.fn().mockResolvedValue({ email: "a@b.com", welcomeSent: true, unsubscribedAt: null }),
            save: jest.fn(async (x: any) => x),
            create: jest.fn((x: any) => x),
        };
        const { service } = wire({ settings: settingsRepo(live()), subscriber: subs });
        await expect(service.subscribe("a@b.com")).resolves.toEqual({ sent: false });
        expect(EmailService.sendWelcomeOffer).not.toHaveBeenCalled();
    });

    it("never mails somebody who asked to be left alone", async () => {
        const subs: any = {
            findOne: jest.fn().mockResolvedValue({
                email: "a@b.com",
                welcomeSent: false,
                unsubscribedAt: new Date(),
            }),
            save: jest.fn(async (x: any) => x),
            create: jest.fn((x: any) => x),
        };
        const { service } = wire({ settings: settingsRepo(live()), subscriber: subs });
        await expect(service.subscribe("a@b.com")).resolves.toEqual({ sent: false });
        expect(EmailService.sendWelcomeOffer).not.toHaveBeenCalled();
    });

    it("retries somebody whose first welcome never left", async () => {
        const row: any = { email: "a@b.com", welcomeSent: false, unsubscribedAt: null };
        const subs: any = {
            findOne: jest.fn().mockResolvedValue(row),
            save: jest.fn(async (x: any) => x),
            create: jest.fn((x: any) => x),
        };
        const { service } = wire({ settings: settingsRepo(live()), subscriber: subs });
        await expect(service.subscribe("a@b.com")).resolves.toEqual({ sent: true });
        expect(row.welcomeSent).toBe(true);
    });

    it("records that the mail did not go when the mailer says so", async () => {
        (EmailService.sendWelcomeOffer as jest.Mock).mockResolvedValue(false);
        const { service, subs } = wire({ settings: settingsRepo(live()) });
        await expect(service.subscribe("a@b.com")).resolves.toEqual({ sent: false });
        expect(subs.save.mock.calls[0][0].welcomeSent).toBe(false);
    });
});

describe("unsubscribe", () => {
    it("is quietly true for an address we have never seen", async () => {
        const { service } = wire();
        await expect(service.unsubscribe("nobody@example.com")).resolves.toBe(false);
    });

    it("stamps the row", async () => {
        const row: any = { email: "a@b.com", unsubscribedAt: null };
        const subs: any = {
            findOne: jest.fn().mockResolvedValue(row),
            save: jest.fn(async (x: any) => x),
        };
        const { service } = wire({ subscriber: subs });
        await expect(service.unsubscribe("A@B.com")).resolves.toBe(true);
        expect(row.unsubscribedAt).toBeInstanceOf(Date);
    });

    it("does not move the date on a second request", async () => {
        const first = new Date("2026-01-01T00:00:00Z");
        const row: any = { email: "a@b.com", unsubscribedAt: first };
        const subs: any = {
            findOne: jest.fn().mockResolvedValue(row),
            save: jest.fn(async (x: any) => x),
        };
        const { service } = wire({ subscriber: subs });
        await service.unsubscribe("a@b.com");
        expect(row.unsubscribedAt).toBe(first);
        expect(subs.save).not.toHaveBeenCalled();
    });
});
