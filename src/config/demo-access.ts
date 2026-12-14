/**
 * The store-review demo account.
 *
 * App Store and Play review need a login that works without a real phone, so
 * the bypass has to exist. What it must NOT be is a constant in the source:
 * `+233000000000` with OTP `123456` was readable by anyone with the repo or
 * the app binary, and the matching account carried an approved admin role.
 *
 * Both halves now come from the environment and are empty unless configured,
 * so an unconfigured deployment has no bypass at all.
 */

const list = (raw: string | undefined): string[] =>
    (raw || "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);

/** Read at call time, not at import time, so configuration is never cached. */
export function demoNumbers(): string[] {
    return list(process.env.DEMO_PHONE_NUMBERS);
}

export function isDemoNumber(phoneNumber: string | undefined | null): boolean {
    if (!phoneNumber) return false;
    return demoNumbers().includes(phoneNumber);
}

/**
 * True only when this is a configured demo number AND a demo code is set AND
 * it matches. Each condition is required: an empty DEMO_OTP_CODE must never
 * mean "any code is fine".
 */
export function demoOtpMatches(phoneNumber: string, code: string): boolean {
    const expected = process.env.DEMO_OTP_CODE || "";
    if (!expected) return false;
    if (!isDemoNumber(phoneNumber)) return false;
    return code === expected;
}
