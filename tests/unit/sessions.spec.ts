import { describe, expect, it } from "vitest";
import { parseCookieHeader, serializeSessionCookie } from "../../src/server/security/cookies.js";
import { secretsEqual, SessionManager } from "../../src/server/security/sessions.js";

describe("SessionManager", () => {
  it("issues distinct high-entropy secrets per instance", () => {
    const a = new SessionManager();
    const b = new SessionManager();
    // 32 random bytes => 43 base64url chars; equality across instances would
    // mean the token is not actually random.
    expect(a.bootstrapToken).toHaveLength(43);
    expect(a.bootstrapToken).not.toBe(b.bootstrapToken);

    const session = a.exchangeBootstrap(a.bootstrapToken);
    expect(session).not.toBeNull();
    expect(session?.sessionId).toHaveLength(43);
    expect(session?.csrfToken).toHaveLength(43);
    expect(session?.sessionId).not.toBe(session?.csrfToken);
  });

  it("exchanges the bootstrap token exactly once", () => {
    const manager = new SessionManager();
    const first = manager.exchangeBootstrap(manager.bootstrapToken);
    expect(first).not.toBeNull();
    // Replay of the same token fails, and the first session stays valid.
    expect(manager.exchangeBootstrap(manager.bootstrapToken)).toBeNull();
    expect(manager.validateSession(first?.sessionId)).toEqual({
      csrfToken: first?.csrfToken,
    });
  });

  it("rejects wrong tokens without consuming the real one", () => {
    const manager = new SessionManager();
    expect(manager.exchangeBootstrap("wrong-token")).toBeNull();
    expect(manager.exchangeBootstrap(manager.bootstrapToken)).not.toBeNull();
  });

  it("expires the bootstrap token after its TTL", () => {
    let now = 1_000;
    const manager = new SessionManager({ bootstrapTtlMs: 500, now: () => now });
    now = 1_501;
    expect(manager.exchangeBootstrap(manager.bootstrapToken)).toBeNull();
  });

  it("expires idle sessions and refreshes active ones (sliding TTL)", () => {
    let now = 0;
    const manager = new SessionManager({ sessionTtlMs: 1_000, now: () => now });
    const session = manager.exchangeBootstrap(manager.bootstrapToken);
    expect(session).not.toBeNull();
    const id = session?.sessionId ?? "";

    // Activity at t=900 slides the expiry to t=1900.
    now = 900;
    expect(manager.validateSession(id)).not.toBeNull();
    now = 1_800;
    expect(manager.validateSession(id)).not.toBeNull();

    // 1000ms of silence ends the session; a dead session stays dead.
    now = 3_000;
    expect(manager.validateSession(id)).toBeNull();
    now = 3_001;
    expect(manager.validateSession(id)).toBeNull();
  });

  it("validates CSRF tokens against the right session only", () => {
    const manager = new SessionManager();
    const session = manager.exchangeBootstrap(manager.bootstrapToken);
    const id = session?.sessionId ?? "";
    const csrf = session?.csrfToken ?? "";
    expect(manager.validateCsrf(id, csrf)).toBe(true);
    expect(manager.validateCsrf(id, `${csrf}x`)).toBe(false);
    expect(manager.validateCsrf(id, "")).toBe(false);
    expect(manager.validateCsrf(id, undefined)).toBe(false);
    expect(manager.validateCsrf("unknown-session", csrf)).toBe(false);
  });

  it("rejects undefined and empty session ids", () => {
    const manager = new SessionManager();
    expect(manager.validateSession(undefined)).toBeNull();
    expect(manager.validateSession("")).toBeNull();
    expect(manager.validateSession("not-a-session")).toBeNull();
  });
});

describe("secretsEqual", () => {
  it("compares equal and unequal secrets, including length mismatches", () => {
    expect(secretsEqual("abc", "abc")).toBe(true);
    expect(secretsEqual("abc", "abd")).toBe(false);
    expect(secretsEqual("abc", "abcd")).toBe(false);
    expect(secretsEqual("", "")).toBe(true);
  });
});

describe("cookie helpers", () => {
  it("parses cookie headers, keeping the first duplicate and unquoting", () => {
    const parsed = parseCookieHeader('a=1; b="two"; a=ignored; malformed; c=');
    expect(parsed.get("a")).toBe("1");
    expect(parsed.get("b")).toBe("two");
    expect(parsed.get("c")).toBe("");
    expect(parsed.has("malformed")).toBe(false);
    expect(parseCookieHeader(undefined).size).toBe(0);
  });

  it("serializes the HttpOnly SameSite=Strict session cookie", () => {
    expect(serializeSessionCookie("name", "value")).toBe(
      "name=value; HttpOnly; SameSite=Strict; Path=/",
    );
  });
});
