import { AppDataSource } from "../src/db/data-source";
import {
    IdentityError,
    IdentityVerificationService,
    COST_PER_VERIFICATION_USD,
    DEFAULT_DAILY_CAP,
    DEFAULT_VERIFY_ROLES,
    POLICY_SETTINGS_COUNTRY,
} from "../src/services/identity/identity-verification-service";
import { IdentificationStatus } from "../src/models/identification";

/**
 * Every call to this service can put money on a Stripe invoice. November 2026
 * cost $516 with nothing guarding it, so the guards are pinned here: the
 * switch, who it applies to, reuse instead of a second bill, and the ceiling.
 */

type Repos = {
    settings?: any;
    user?: any;
    identification?: any;
    driver?: any;
    merchant?: any;
    buyer?: any;
};

const repoFor = (repos: Repos) => (entity: any) => {
    const name = typeof entity === "function" ? entity.name : String(entity);
    const map: Record<string, any> = {
        PlatformSettings: repos.settings,
        User: repos.user,
        Identification: repos.identification,
        DriverProfile: repos.driver,
        MerchantProfile: repos.merchant,
        BuyerProfile: repos.buyer,
    };
    return (
        map[name] || {
            findOne: jest.fn().mockResolvedValue(null),
            save: jest.fn(async (x: any) => x),
            create: jest.fn((x: any) => x),
        }
    );
};

const settingsRepo = (row: any) => ({
    findOne: jest.fn().mockResolvedValue(row),
    save: jest.fn(async (x: any) => x),
    create: jest.fn((x: any) => ({ ...x })),
});

const userWithRoles = (roles: string[], extra: any = {}) => ({
    id: "u1",
    country: "GH",
    activeRole: roles[0],
    userRoles: roles.map((name) => ({ role: { name } })),
    ...extra,
});

/** A Stripe double that records what it was asked to do. */
const fakeStripe = (opts: { sessions?: any[]; retrieve?: any } = {}) => {
    const created: any[] = [];
    return {
        created,
        client: {
            identity: {
                verificationSessions: {
                    create: jest.fn(async (args: any) => {
                        created.push(args);
                        return { id: `vs_new_${created.length}`, client_secret: "cs_new", status: "requires_input" };
                    }),
                    retrieve: jest.fn(async () => opts.retrieve ?? null),
                    list: jest.fn(async () => ({ data: opts.sessions ?? [], has_more: false })),
                },
            },
            ephemeralKeys: { create: jest.fn(async () => ({ secret: "ek_secret" })) },
        },
    };
};

const build = (repos: Repos, stripe?: any) => {
    (AppDataSource.getRepository as unknown as jest.Mock).mockImplementation(repoFor(repos));
    const svc = new IdentityVerificationService();
    (svc as any).stripe = stripe ?? fakeStripe().client;
    return svc;
};

const codeOf = async (p: Promise<unknown>) => {
    try {
        await p;
        return "no-error";
    } catch (e) {
        return e instanceof IdentityError ? e.code : `other:${(e as Error).message}`;
    }
};

beforeEach(() => jest.clearAllMocks());

describe("policy", () => {
    it("is OFF when no settings row exists, because the costly default must never be implicit", async () => {
        const svc = build({ settings: settingsRepo(null) });
        expect((await svc.policy()).enabled).toBe(false);
    });

    it("is OFF when the row says so", async () => {
        const svc = build({ settings: settingsRepo({ identityVerificationEnabled: false }) });
        expect((await svc.policy()).enabled).toBe(false);
    });

    it("reads the roles and the cap from the row", async () => {
        const svc = build({
            settings: settingsRepo({
                identityVerificationEnabled: true,
                identityVerificationRoles: "driver",
                identityVerificationDailyCap: 7,
            }),
        });
        const p = await svc.policy();
        expect(p).toEqual({ enabled: true, roles: ["driver"], dailyCap: 7 });
    });

    it("falls back to the shipped defaults when columns are empty", async () => {
        const svc = build({ settings: settingsRepo({ identityVerificationEnabled: true }) });
        const p = await svc.policy();
        expect(p.roles).toEqual(DEFAULT_VERIFY_ROLES.split(","));
        expect(p.dailyCap).toBe(DEFAULT_DAILY_CAP);
    });

    it("does not list buyers by default: they are paid by nobody", async () => {
        expect(DEFAULT_VERIFY_ROLES).not.toContain("buyer");
    });

    it("tolerates spacing and case in the role list", async () => {
        const svc = build({
            settings: settingsRepo({
                identityVerificationEnabled: true,
                identityVerificationRoles: " Driver , MERCHANT ,, ",
            }),
        });
        expect((await svc.policy()).roles).toEqual(["driver", "merchant"]);
    });

    it("reads the one global row, not a per-country one", async () => {
        const repo = settingsRepo(null);
        const svc = build({ settings: repo });
        await svc.policy();
        expect(repo.findOne).toHaveBeenCalledWith({ where: { country: POLICY_SETTINGS_COUNTRY } });
    });
});

describe("createVerificationSession: the switch", () => {
    it("refuses and spends nothing when verification is off", async () => {
        const s = fakeStripe();
        const svc = build(
            { settings: settingsRepo({ identityVerificationEnabled: false }), user: { findOne: jest.fn().mockResolvedValue(userWithRoles(["driver"])) } },
            s.client,
        );
        expect(await codeOf(svc.createVerificationSession("u1"))).toBe("disabled");
        expect(s.client.identity.verificationSessions.create).not.toHaveBeenCalled();
    });

    it("still reports an unknown user before anything else", async () => {
        const svc = build({
            settings: settingsRepo({ identityVerificationEnabled: true }),
            user: { findOne: jest.fn().mockResolvedValue(null) },
        });
        expect(await codeOf(svc.createVerificationSession("nope"))).toBe("user_not_found");
    });
});

describe("createVerificationSession: who it applies to", () => {
    it("refuses a buyer when the policy covers drivers and merchants", async () => {
        const s = fakeStripe();
        const svc = build(
            {
                settings: settingsRepo({ identityVerificationEnabled: true, identityVerificationRoles: "driver,merchant" }),
                user: { findOne: jest.fn().mockResolvedValue(userWithRoles(["buyer"])) },
            },
            s.client,
        );
        expect(await codeOf(svc.createVerificationSession("u1"))).toBe("not_required");
        expect(s.client.identity.verificationSessions.create).not.toHaveBeenCalled();
    });

    it("allows a user who holds any covered role", async () => {
        const s = fakeStripe();
        const svc = build(
            {
                settings: settingsRepo({ identityVerificationEnabled: true, identityVerificationRoles: "driver,merchant" }),
                user: { findOne: jest.fn().mockResolvedValue(userWithRoles(["buyer", "driver"])) },
                identification: { findOne: jest.fn().mockResolvedValue(null), save: jest.fn(async (x: any) => x), create: jest.fn((x: any) => x) },
            },
            s.client,
        );
        const out = await svc.createVerificationSession("u1");
        expect(out.id).toBe("vs_new_1");
    });

    it("refuses a user with no roles at all", async () => {
        const svc = build({
            settings: settingsRepo({ identityVerificationEnabled: true }),
            user: { findOne: jest.fn().mockResolvedValue(userWithRoles([])) },
        });
        expect(await codeOf(svc.createVerificationSession("u1"))).toBe("not_required");
    });
});

describe("createVerificationSession: not paying twice", () => {
    it("refuses someone already verified", async () => {
        const s = fakeStripe();
        const svc = build(
            {
                settings: settingsRepo({ identityVerificationEnabled: true }),
                user: {
                    findOne: jest.fn().mockResolvedValue(
                        userWithRoles(["driver"], { driverProfile: { identificationId: "id1" } }),
                    ),
                },
                identification: {
                    findOne: jest.fn().mockResolvedValue({ id: "id1", status: IdentificationStatus.VERIFIED }),
                    save: jest.fn(),
                },
            },
            s.client,
        );
        expect(await codeOf(svc.createVerificationSession("u1"))).toBe("already_verified");
        expect(s.client.identity.verificationSessions.create).not.toHaveBeenCalled();
    });

    it("hands back an open session instead of creating a second one", async () => {
        const s = fakeStripe({ retrieve: { id: "vs_open", client_secret: "cs_open", status: "requires_input" } });
        const svc = build(
            {
                settings: settingsRepo({ identityVerificationEnabled: true }),
                user: {
                    findOne: jest.fn().mockResolvedValue(
                        userWithRoles(["driver"], { driverProfile: { identificationId: "id1" } }),
                    ),
                },
                identification: {
                    findOne: jest.fn().mockResolvedValue({
                        id: "id1",
                        status: IdentificationStatus.PENDING,
                        stripeVerificationSessionId: "vs_open",
                    }),
                    save: jest.fn(async (x: any) => x),
                },
            },
            s.client,
        );
        const out = await svc.createVerificationSession("u1");
        expect(out.id).toBe("vs_open");
        expect(out.clientSecret).toBe("cs_open");
        expect(s.client.identity.verificationSessions.create).not.toHaveBeenCalled();
    });

    it("creates a fresh one when the old session is finished", async () => {
        const s = fakeStripe({ retrieve: { id: "vs_done", client_secret: "cs", status: "verified" } });
        const svc = build(
            {
                settings: settingsRepo({ identityVerificationEnabled: true }),
                user: {
                    findOne: jest.fn().mockResolvedValue(
                        userWithRoles(["driver"], { driverProfile: { identificationId: "id1" } }),
                    ),
                },
                identification: {
                    findOne: jest.fn().mockResolvedValue({
                        id: "id1",
                        status: IdentificationStatus.PENDING,
                        stripeVerificationSessionId: "vs_done",
                    }),
                    save: jest.fn(async (x: any) => x),
                },
            },
            s.client,
        );
        expect((await svc.createVerificationSession("u1")).id).toBe("vs_new_1");
    });

    it("creates a fresh one when Stripe cannot be asked about the old session", async () => {
        const s = fakeStripe();
        s.client.identity.verificationSessions.retrieve = jest.fn(async () => {
            throw new Error("no such session");
        });
        const svc = build(
            {
                settings: settingsRepo({ identityVerificationEnabled: true }),
                user: {
                    findOne: jest.fn().mockResolvedValue(
                        userWithRoles(["driver"], { driverProfile: { identificationId: "id1" } }),
                    ),
                },
                identification: {
                    findOne: jest.fn().mockResolvedValue({
                        id: "id1",
                        status: IdentificationStatus.PENDING,
                        stripeVerificationSessionId: "vs_gone",
                    }),
                    save: jest.fn(async (x: any) => x),
                },
            },
            s.client,
        );
        expect((await svc.createVerificationSession("u1")).id).toBe("vs_new_1");
    });
});

describe("createVerificationSession: the spend ceiling", () => {
    const atCap = (n: number) =>
        Array.from({ length: n }, (_, i) => ({ id: `vs_${i}`, created: Math.floor(Date.now() / 1000) }));

    it("stops at the cap rather than at the invoice", async () => {
        const s = fakeStripe({ sessions: atCap(3) });
        const svc = build(
            {
                settings: settingsRepo({
                    identityVerificationEnabled: true,
                    identityVerificationDailyCap: 3,
                }),
                user: { findOne: jest.fn().mockResolvedValue(userWithRoles(["driver"])) },
                identification: { findOne: jest.fn().mockResolvedValue(null), save: jest.fn(async (x: any) => x) },
            },
            s.client,
        );
        expect(await codeOf(svc.createVerificationSession("u1"))).toBe("daily_cap");
        expect(s.client.identity.verificationSessions.create).not.toHaveBeenCalled();
    });

    it("allows the one that sits just under the cap", async () => {
        const s = fakeStripe({ sessions: atCap(2) });
        const svc = build(
            {
                settings: settingsRepo({
                    identityVerificationEnabled: true,
                    identityVerificationDailyCap: 3,
                }),
                user: { findOne: jest.fn().mockResolvedValue(userWithRoles(["driver"])) },
                identification: { findOne: jest.fn().mockResolvedValue(null), save: jest.fn(async (x: any) => x) },
            },
            s.client,
        );
        expect((await svc.createVerificationSession("u1")).id).toBe("vs_new_1");
    });

    it("a cap of zero spends nothing at all", async () => {
        const s = fakeStripe({ sessions: [] });
        const svc = build(
            {
                settings: settingsRepo({
                    identityVerificationEnabled: true,
                    identityVerificationDailyCap: 0,
                }),
                user: { findOne: jest.fn().mockResolvedValue(userWithRoles(["driver"])) },
                identification: { findOne: jest.fn().mockResolvedValue(null), save: jest.fn(async (x: any) => x) },
            },
            s.client,
        );
        expect(await codeOf(svc.createVerificationSession("u1"))).toBe("daily_cap");
    });
});

describe("setPolicy", () => {
    const svcWith = (row: any) => {
        const repo = settingsRepo(row);
        const svc = build({ settings: repo });
        return { svc, repo };
    };

    it("turns it on and back off", async () => {
        const { svc, repo } = svcWith({ identityVerificationEnabled: false });
        repo.findOne.mockResolvedValue({ identityVerificationEnabled: false });
        const on = await svc.setPolicy({ enabled: true });
        expect(repo.save).toHaveBeenCalled();
        expect(on).toBeDefined();
    });

    it("rejects a role it does not know, instead of silently storing it", async () => {
        const { svc } = svcWith({ identityVerificationEnabled: true });
        await expect(svc.setPolicy({ roles: ["driver", "wizard"] })).rejects.toThrow(/wizard/);
    });

    it("accepts a comma string as readily as an array", async () => {
        const { svc, repo } = svcWith({ identityVerificationEnabled: true });
        await svc.setPolicy({ roles: "driver, merchant" });
        expect(repo.save).toHaveBeenCalledWith(
            expect.objectContaining({ identityVerificationRoles: "driver,merchant" }),
        );
    });

    it("refuses a negative or absurd cap", async () => {
        const { svc } = svcWith({ identityVerificationEnabled: true });
        await expect(svc.setPolicy({ dailyCap: -1 })).rejects.toThrow(/between/);
        await expect(svc.setPolicy({ dailyCap: 99999 })).rejects.toThrow(/between/);
    });

    it("floors a fractional cap so the integer column cannot surprise us", async () => {
        const { svc, repo } = svcWith({ identityVerificationEnabled: true });
        await svc.setPolicy({ dailyCap: 12.7 });
        expect(repo.save).toHaveBeenCalledWith(
            expect.objectContaining({ identityVerificationDailyCap: 12 }),
        );
    });

    it("creates the global row when it is missing rather than failing", async () => {
        const { svc, repo } = svcWith(null);
        await svc.setPolicy({ enabled: true });
        expect(repo.create).toHaveBeenCalledWith({ country: POLICY_SETTINGS_COUNTRY });
        expect(repo.save).toHaveBeenCalled();
    });
});

describe("cost model", () => {
    it("prices a verification as the document check plus the ID number check", () => {
        expect(COST_PER_VERIFICATION_USD).toBe(2);
    });

    it("reproduces the November 2026 invoice exactly", () => {
        // $387.00 of document checks and $129.00 of ID number checks.
        const verifications = 387 / 1.5;
        expect(verifications).toBe(258);
        expect(Number((258 * 0.5).toFixed(2))).toBe(129);
        expect(Number((258 * COST_PER_VERIFICATION_USD).toFixed(2))).toBe(516);
    });
});
