import { AppDataSource } from "../src/db/data-source";
import { requireRole } from "../src/middleware/role-middleware";
import { issueSessionToken } from "../src/utils/session-token";

/**
 * The gate that stops an admin route answering an unproven identity.
 *
 * Several ordinary app routes list "admin" beside buyer/driver/merchant
 * (search, products, ratings). An earlier version of this gate used
 * `some(privileged)` and would have refused every one of them for every app
 * user, so the mixed-role case is pinned here as hard as the admin one.
 */

const SECRET = "gate-test-secret";
let saved: Record<string, string | undefined>;

const userRow = (id: string, roles: string[]) => ({
    id,
    phoneNumber: "+233501234567",
    email: null,
    userRoles: roles.map((name) => ({ role: { name }, status: "approved", allowedCountries: [], allowedCities: [] })),
});

const mockUser = (row: any) =>
    (AppDataSource.getRepository as unknown as jest.Mock).mockImplementation(() => ({
        findOne: jest.fn().mockResolvedValue(row),
    }));

const run = async (roles: string[], headers: Record<string, string>, row: any) => {
    mockUser(row);
    const req: any = { headers, body: {}, query: {}, originalUrl: "/api/v1/admin/x" };
    const res: any = {
        statusCode: 0,
        payload: undefined,
        status(code: number) { this.statusCode = code; return this; },
        json(body: any) { this.payload = body; return this; },
    };
    let nexted = false;
    await requireRole(roles)(req, res, () => { nexted = true; });
    return { nexted, status: res.statusCode, body: res.payload, req };
};

beforeEach(() => {
    saved = {
        SESSION_TOKEN_SECRET: process.env.SESSION_TOKEN_SECRET,
        REQUIRE_TOKEN_FOR_ADMIN: process.env.REQUIRE_TOKEN_FOR_ADMIN,
    };
    process.env.SESSION_TOKEN_SECRET = SECRET;
    process.env.REQUIRE_TOKEN_FOR_ADMIN = "true";
    jest.clearAllMocks();
});

afterEach(() => {
    for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
    }
});

describe("admin routes with the gate on", () => {
    it("refuses an admin route reached with only a phone header", async () => {
        const r = await run(["admin"], { "x-user-phone": "+233501234567" }, userRow("a1", ["admin"]));
        expect(r.nexted).toBe(false);
        expect(r.status).toBe(401);
        expect(r.body.code).toBe("session_token_required");
    });

    it("admits an admin route with a valid session token", async () => {
        const token = issueSessionToken("a1");
        const r = await run(["admin"], { authorization: `Bearer ${token}` }, userRow("a1", ["admin"]));
        expect(r.nexted).toBe(true);
    });

    it("refuses an admin route with a forged token and no phone", async () => {
        const token = issueSessionToken("a1");
        const forged = `${token.split(".")[0]}.${"A".repeat(43)}`;
        const r = await run(["admin"], { authorization: `Bearer ${forged}` }, userRow("a1", ["admin"]));
        expect(r.nexted).toBe(false);
        expect(r.status).toBe(400);
    });

    it("refuses super_admin on a phone header too", async () => {
        const r = await run(["super_admin"], { "x-user-phone": "+233501234567" }, userRow("a1", ["super_admin"]));
        expect(r.status).toBe(401);
    });

    it("still refuses a token holder who does not hold the role", async () => {
        const token = issueSessionToken("b1");
        const r = await run(["admin"], { authorization: `Bearer ${token}` }, userRow("b1", ["buyer"]));
        expect(r.nexted).toBe(false);
        expect(r.status).toBe(403);
    });
});

describe("ordinary routes are untouched by the gate", () => {
    it("lets an app user reach a route that lists admin beside ordinary roles", async () => {
        // searchRoutes, productRoutes and ratingRoutes all look like this.
        const r = await run(
            ["buyer", "driver", "merchant", "admin"],
            { "x-user-phone": "+233501234567" },
            userRow("u1", ["buyer"]),
        );
        expect(r.nexted).toBe(true);
    });

    it("lets a plain buyer route through on a phone header", async () => {
        const r = await run(["buyer"], { "x-user-phone": "+233501234567" }, userRow("u1", ["buyer"]));
        expect(r.nexted).toBe(true);
    });

    it("lets a driver route through on a phone header", async () => {
        const r = await run(["driver", "admin"], { "x-user-phone": "+233501234567" }, userRow("u1", ["driver"]));
        expect(r.nexted).toBe(true);
    });
});

describe("with the gate off, nothing changes for anyone", () => {
    beforeEach(() => { process.env.REQUIRE_TOKEN_FOR_ADMIN = "false"; });

    it("an admin phone header is still accepted", async () => {
        const r = await run(["admin"], { "x-user-phone": "+233501234567" }, userRow("a1", ["admin"]));
        expect(r.nexted).toBe(true);
    });
});

describe("the token identifies the caller, not the phone header", () => {
    it("ignores a phone header that points at someone else", async () => {
        const token = issueSessionToken("a1");
        mockUser(userRow("a1", ["admin"]));
        const req: any = {
            headers: { authorization: `Bearer ${token}`, "x-user-phone": "+233209999999" },
            body: {}, query: {}, originalUrl: "/api/v1/admin/x",
        };
        const res: any = { status() { return this; }, json() { return this; } };
        await requireRole(["admin"])(req, res, () => {});
        expect(req.user.id).toBe("a1");
    });
});
