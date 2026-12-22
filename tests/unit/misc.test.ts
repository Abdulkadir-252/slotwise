import { describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.js";
import { hashToken, hmacSha256Hex, randomToken, safeEqualHex } from "../../src/lib/crypto.js";
import { hashPassword, passwordSchema, verifyPassword } from "../../src/lib/password.js";
import { normalizeEmail, slugify } from "../../src/lib/strings.js";

describe("config", () => {
  it("rejects a short JWT secret and pglite in production", () => {
    expect(() => loadConfig({ JWT_SECRET: "short" })).toThrow(/JWT_SECRET/);
    expect(() => loadConfig({ JWT_SECRET: "x".repeat(32), NODE_ENV: "production" })).toThrow(/DATABASE_URL/);
    expect(() => loadConfig({ JWT_SECRET: "x".repeat(32), EMAIL_PROVIDER: "resend" })).toThrow(/RESEND_API_KEY/);
    expect(loadConfig({ JWT_SECRET: "x".repeat(32) }).JOBS_POLL_MS).toBe(60_000);
  });
});

describe("config on Render", () => {
  it("uses RENDER_EXTERNAL_URL for links unless APP_URL is set", () => {
    const base = { JWT_SECRET: "x".repeat(32), RENDER_EXTERNAL_URL: "https://demo.onrender.com" };
    expect(loadConfig(base).APP_URL).toBe("https://demo.onrender.com");
    expect(loadConfig({ ...base, APP_URL: "https://bookings.example.com" }).APP_URL).toBe("https://bookings.example.com");
  });
});

describe("crypto", () => {
  it("generates unique tokens and stores only their hash", () => {
    const a = randomToken();
    expect(a).not.toBe(randomToken());
    expect(a.length).toBeGreaterThanOrEqual(43);
    expect(hashToken(a)).toMatch(/^[0-9a-f]{64}$/);
    expect(hashToken(a)).not.toContain(a);
  });
  it("compares signatures in constant time", () => {
    const s = hmacSha256Hex("secret", "payload");
    expect(safeEqualHex(s, s)).toBe(true);
    expect(safeEqualHex(s, hmacSha256Hex("secret", "payload2"))).toBe(false);
    expect(safeEqualHex(s, "")).toBe(false);
  });
});

describe("passwords", () => {
  it("hashes with argon2id and verifies", async () => {
    const h = await hashPassword("a-very-good-password-1");
    expect(h).toMatch(/^\$argon2id\$/);
    expect(await verifyPassword(h, "a-very-good-password-1")).toBe(true);
    expect(await verifyPassword(h, "wrong")).toBe(false);
    expect(await verifyPassword("not-a-hash", "x")).toBe(false);
  });
  it("enforces the password policy", () => {
    expect(passwordSchema.safeParse("short1").success).toBe(false);
    expect(passwordSchema.safeParse("onlylettersherexx").success).toBe(false);
    expect(passwordSchema.safeParse("letters-and-symbols").success).toBe(true);
  });
});

describe("strings", () => {
  it("slugifies including Turkish characters", () => {
    expect(slugify("Çiçek Pasajı & Co.")).toBe("cicek-pasaji-co");
  });
  it("normalises email addresses", () => {
    expect(normalizeEmail("  Ayse@Example.COM ")).toBe("ayse@example.com");
  });
});
