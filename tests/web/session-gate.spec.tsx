// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { SessionGate } from "../../src/web/components/SessionGate.js";
import { apiSend } from "../../src/web/api/client.js";
import { getCsrfToken, setCsrfToken } from "../../src/web/api/session-store.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  setCsrfToken(null);
  window.location.hash = "";
});

describe("SessionGate", () => {
  it("exchanges a #bootstrap= token, scrubs the URL and renders the app", async () => {
    window.location.hash = "#bootstrap=test-token-value";
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === "/api/v1/session/exchange") {
        expect(init?.method).toBe("POST");
        expect(JSON.parse(String(init?.body))).toEqual({ token: "test-token-value" });
        return jsonResponse({ authenticated: true, csrfToken: "csrf-abc" });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(
      <SessionGate>
        <p>app content</p>
      </SessionGate>,
    );

    await waitFor(() => expect(screen.getByText("app content")).toBeTruthy());
    // The one-time token must not survive in the URL.
    expect(window.location.hash).toBe("#/");
    expect(getCsrfToken()).toBe("csrf-abc");
  });

  it("recovers an existing cookie session when no token is present", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === "/api/v1/session") {
        return jsonResponse({ authenticated: true, csrfToken: "csrf-recovered" });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(
      <SessionGate>
        <p>app content</p>
      </SessionGate>,
    );
    await waitFor(() => expect(screen.getByText("app content")).toBeTruthy());
    expect(getCsrfToken()).toBe("csrf-recovered");
  });

  it("shows the session-required screen when there is no session", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ error: "unauthorized", message: "no session" }, 401)),
    );
    render(
      <SessionGate>
        <p>app content</p>
      </SessionGate>,
    );
    await waitFor(() => expect(screen.getByText("Session required")).toBeTruthy());
    expect(screen.queryByText("app content")).toBeNull();
    expect(screen.getByText(/no session for the local agent-skill-hub server/)).toBeTruthy();
  });

  it("explains a used or expired bootstrap link", async () => {
    window.location.hash = "#bootstrap=stale-token";
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ error: "invalid-bootstrap", message: "used" }, 403)),
    );
    render(
      <SessionGate>
        <p>app content</p>
      </SessionGate>,
    );
    await waitFor(() =>
      expect(screen.getByText(/one-time link was already used or has expired/)).toBeTruthy(),
    );
    expect(window.location.hash).toBe("#/");
  });
});

describe("api client session integration", () => {
  it("attaches the CSRF header and a JSON body to every mutation", async () => {
    setCsrfToken("csrf-xyz");
    const fetchMock = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      const headers = init?.headers as Record<string, string>;
      expect(headers["x-agent-skill-hub-csrf"]).toBe("csrf-xyz");
      expect(headers["content-type"]).toBe("application/json");
      expect(init?.body).toBe("{}");
      return jsonResponse({ ok: true });
    });
    vi.stubGlobal("fetch", fetchMock);
    await apiSend("POST", "/api/v1/scans");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
