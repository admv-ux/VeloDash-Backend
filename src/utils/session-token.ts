import crypto from "crypto";

/**
 * Signed session tokens.
 *
 * Until now the API identified a caller from a phone number in the request
 * body or an x-user-phone header. A phone number is not a secret, so knowing
 * one was enough to act as that person, including any admin. OTP login
 * already proved who the caller was; the proof was simply thrown away.
 *
 * This keeps that proof. It is a compact HMAC token rather than a JWT
 * library: there is no third party to interoperate with, so a dependency
 * would buy nothing that forty lines of crypto does not already give.
 *
 * Format: base64url(payload) "." base64url(HMAC-SHA256(payload))
 */

const DEFAULT_TTL_DAYS = 60;

export interface SessionClaims {
    /** The user this token speaks for. */
    uid: string;
    /** Issued at, seconds since epoch. */
    iat: number;
    /** Expires at, seconds since epoch. */
    exp: number;
}

const b64url = (buf: Buffer): string => buf.toString("base64url");

function secret(): string {
    return process.env.SESSION_TOKEN_SECRET || "";
}

function sign(payload: string): string {
    return b64url(crypto.createHmac("sha256", secret()).update(payload).digest());
}

/**
 * A token for this user, or "" when no secret is configured.
 *
 * Returning "" rather than throwing is deliberate: a deployment that has not
 * been given a secret should still be able to log people in on the legacy
 * path while the secret is being set, instead of failing every login.
 */
export function issueSessionToken(userId: string, ttlDays: number = DEFAULT_TTL_DAYS): string {
    if (!secret() || !userId) return "";
    const now = Math.floor(Date.now() / 1000);
    const claims: SessionClaims = {
        uid: userId,
        iat: now,
        exp: now + Math.round(ttlDays * 24 * 60 * 60),
    };
    const payload = b64url(Buffer.from(JSON.stringify(claims), "utf8"));
    return `${payload}.${sign(payload)}`;
}

/**
 * The claims this token carries, or null if it is absent, malformed, forged
 * or expired. Never throws: a bad token is an unauthenticated caller, not an
 * error that should become a 500.
 */
export function verifySessionToken(token: string | undefined | null): SessionClaims | null {
    if (!token || !secret()) return null;

    const dot = token.indexOf(".");
    if (dot <= 0 || dot === token.length - 1) return null;

    const payload = token.slice(0, dot);
    const given = token.slice(dot + 1);
    const expected = sign(payload);

    // Length first: timingSafeEqual throws on a length mismatch.
    if (given.length !== expected.length) return null;
    if (!crypto.timingSafeEqual(Buffer.from(given), Buffer.from(expected))) return null;

    let claims: SessionClaims;
    try {
        claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    } catch {
        return null;
    }

    if (!claims || typeof claims.uid !== "string" || !claims.uid) return null;
    if (typeof claims.exp !== "number" || claims.exp <= Math.floor(Date.now() / 1000)) return null;

    return claims;
}

/** The bearer token on a request, if there is one. */
export function bearerFrom(headers: Record<string, unknown>): string | null {
    const raw = headers?.authorization ?? (headers as any)?.Authorization;
    const value = Array.isArray(raw) ? raw[0] : raw;
    if (typeof value !== "string") return null;
    const match = /^Bearer\s+(.+)$/i.exec(value.trim());
    return match ? match[1].trim() : null;
}

/** Is a signed session required before an admin route will answer? */
export function adminRequiresToken(): boolean {
    return String(process.env.REQUIRE_TOKEN_FOR_ADMIN || "").toLowerCase() === "true";
}
