import {
    issueSessionToken,
    verifySessionToken,
    bearerFrom,
    adminRequiresToken,
} from "../src/utils/session-token";
import { isDemoNumber, demoOtpMatches, demoNumbers } from "../src/config/demo-access";

/**
 * The API used to identify a caller from a phone number in a header, so
 * knowing an admin's number was enough to read every customer record. These
 * pin the replacement, and the removal of the constants that made the old
 * backdoor trivial.
 */

const SECRET = "test-secret-value-not-a-real-one";
let saved: Record<string, string | undefined>;

beforeEach(() => {
    saved = {
        SESSION_TOKEN_SECRET: process.env.SESSION_TOKEN_SECRET,
        REQUIRE_TOKEN_FOR_ADMIN: process.env.REQUIRE_TOKEN_FOR_ADMIN,
        DEMO_PHONE_NUMBERS: process.env.DEMO_PHONE_NUMBERS,
        DEMO_OTP_CODE: process.env.DEMO_OTP_CODE,
    };
    process.env.SESSION_TOKEN_SECRET = SECRET;
});

afterEach(() => {
    for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
    }
});

describe("issue and verify", () => {
    it("round-trips the user it was issued for", () => {
        const t = issueSessionToken("user-123");
        expect(verifySessionToken(t)?.uid).toBe("user-123");
    });

    it("produces a two-part token", () => {
        expect(issueSessionToken("u").split(".")).toHaveLength(2);
    });

    it("does not put the user id in the clear", () => {
        expect(issueSessionToken("user-123")).not.toContain("user-123");
    });

    it("rejects a token signed with a different secret", () => {
        const t = issueSessionToken("user-123");
        process.env.SESSION_TOKEN_SECRET = "a-different-secret-entirely";
        expect(verifySessionToken(t)).toBeNull();
    });

    it("rejects a tampered payload", () => {
        const t = issueSessionToken("user-123");
        const [payload, sig] = t.split(".");
        const forged = Buffer.from(
            JSON.stringify({ uid: "someone-else", iat: 1, exp: 2 ** 31 }),
            "utf8",
        ).toString("base64url");
        expect(forged).not.toBe(payload);
        expect(verifySessionToken(`${forged}.${sig}`)).toBeNull();
    });

    it("rejects a tampered signature", () => {
        const [payload, sig] = issueSessionToken("user-123").split(".");
        const flipped = (sig[0] === "A" ? "B" : "A") + sig.slice(1);
        expect(verifySessionToken(`${payload}.${flipped}`)).toBeNull();
    });

    it("rejects an expired token", () => {
        const t = issueSessionToken("user-123", -1);
        expect(verifySessionToken(t)).toBeNull();
    });

    it("accepts one that has not expired yet", () => {
        expect(verifySessionToken(issueSessionToken("user-123", 1))?.uid).toBe("user-123");
    });

    it.each([undefined, null, "", "garbage", "a.b", ".", "x.", ".y", "no-dot-at-all"])(
        "rejects malformed input %p without throwing",
        (bad) => {
            expect(() => verifySessionToken(bad as any)).not.toThrow();
            expect(verifySessionToken(bad as any)).toBeNull();
        },
    );

    it("issues nothing when no secret is configured", () => {
        delete process.env.SESSION_TOKEN_SECRET;
        expect(issueSessionToken("user-123")).toBe("");
    });

    it("verifies nothing when no secret is configured, even a once-valid token", () => {
        const t = issueSessionToken("user-123");
        delete process.env.SESSION_TOKEN_SECRET;
        expect(verifySessionToken(t)).toBeNull();
    });

    it("issues nothing for an empty user id", () => {
        expect(issueSessionToken("")).toBe("");
    });

    it("gives every token an expiry in the future", () => {
        const claims = verifySessionToken(issueSessionToken("u"))!;
        expect(claims.exp).toBeGreaterThan(Math.floor(Date.now() / 1000));
        expect(claims.exp).toBeGreaterThan(claims.iat);
    });
});

describe("bearerFrom", () => {
    it("reads a normal header", () => {
        expect(bearerFrom({ authorization: "Bearer abc.def" })).toBe("abc.def");
    });

    it("is case insensitive about the scheme", () => {
        expect(bearerFrom({ authorization: "bearer abc" })).toBe("abc");
    });

    it("tolerates extra whitespace", () => {
        expect(bearerFrom({ authorization: "  Bearer    abc  " })).toBe("abc");
    });

    it.each([{}, { authorization: "" }, { authorization: "Basic abc" }, { authorization: 42 }])(
        "returns null for %p",
        (h) => expect(bearerFrom(h as any)).toBeNull(),
    );
});

describe("adminRequiresToken", () => {
    it("is off unless explicitly switched on", () => {
        delete process.env.REQUIRE_TOKEN_FOR_ADMIN;
        expect(adminRequiresToken()).toBe(false);
    });

    it.each(["true", "TRUE", "True"])("is on for %p", (v) => {
        process.env.REQUIRE_TOKEN_FOR_ADMIN = v;
        expect(adminRequiresToken()).toBe(true);
    });

    it.each(["false", "1", "yes", ""])("stays off for %p", (v) => {
        process.env.REQUIRE_TOKEN_FOR_ADMIN = v;
        expect(adminRequiresToken()).toBe(false);
    });
});

describe("demo access is no longer a source-code constant", () => {
    it("has no demo numbers unless configured", () => {
        delete process.env.DEMO_PHONE_NUMBERS;
        expect(demoNumbers()).toEqual([]);
        expect(isDemoNumber("+233000000000")).toBe(false);
    });

    it("no longer treats the old hardcoded number as special by default", () => {
        delete process.env.DEMO_PHONE_NUMBERS;
        delete process.env.DEMO_OTP_CODE;
        expect(demoOtpMatches("+233000000000", "123456")).toBe(false);
    });

    it("accepts the configured number and code", () => {
        process.env.DEMO_PHONE_NUMBERS = "+233000000000, +233000000001";
        process.env.DEMO_OTP_CODE = "424242";
        expect(isDemoNumber("+233000000001")).toBe(true);
        expect(demoOtpMatches("+233000000000", "424242")).toBe(true);
    });

    it("refuses the wrong code for a configured number", () => {
        process.env.DEMO_PHONE_NUMBERS = "+233000000000";
        process.env.DEMO_OTP_CODE = "424242";
        expect(demoOtpMatches("+233000000000", "123456")).toBe(false);
    });

    it("an empty demo code never means any code is accepted", () => {
        process.env.DEMO_PHONE_NUMBERS = "+233000000000";
        process.env.DEMO_OTP_CODE = "";
        expect(demoOtpMatches("+233000000000", "")).toBe(false);
        expect(demoOtpMatches("+233000000000", "123456")).toBe(false);
    });

    it("does not treat an unconfigured number as a demo number", () => {
        process.env.DEMO_PHONE_NUMBERS = "+233000000000";
        process.env.DEMO_OTP_CODE = "424242";
        expect(demoOtpMatches("+233501234567", "424242")).toBe(false);
    });
});
