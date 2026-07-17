// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ApprovedRootsResponse } from "../../src/shared/contracts/approved-roots.js";
import { SettingsPage } from "../../src/web/pages/SettingsPage.js";

const rootsPayload: ApprovedRootsResponse = {
  roots: [
    {
      id: "r".repeat(64),
      path: "/opt/shared-skills",
      realPath: "/opt/shared-skills",
      name: "shared-skills",
      addedAt: "2026-07-17T00:00:00.000Z",
      exists: true,
    },
  ],
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function renderPage({ addStatus = 201 }: { addStatus?: number } = {}) {
  const calls: Array<{ url: string; method: string; body: unknown }> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const method = init?.method ?? "GET";
      calls.push({ url, method, body: init?.body === undefined ? null : JSON.parse(String(init.body)) });
      if (url === "/api/v1/approved-roots" && method === "GET") {
        return jsonResponse(rootsPayload);
      }
      if (url === "/api/v1/approved-roots" && method === "POST") {
        return addStatus === 201
          ? jsonResponse({ root: rootsPayload.roots[0] }, 201)
          : jsonResponse(
              { error: "root-too-broad", message: "a filesystem root cannot be approved" },
              addStatus,
            );
      }
      if (url.startsWith("/api/v1/approved-roots/") && method === "DELETE") {
        return new Response(null, { status: 204 });
      }
      if (url === "/api/v1/projects") {
        return jsonResponse({ projects: [] });
      }
      if (url === "/api/v1/scans/current") {
        return jsonResponse({ error: "no-scan", message: "none" }, 404);
      }
      return jsonResponse({ error: "not-found", message: url }, 404);
    }),
  );
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <SettingsPage />
    </QueryClientProvider>,
  );
  return calls;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("SettingsPage", () => {
  it("lists approved roots and submits a new approval", async () => {
    const calls = renderPage();
    expect(await screen.findByText("/opt/shared-skills")).toBeDefined();
    expect(screen.getByText("available")).toBeDefined();

    fireEvent.change(screen.getByLabelText("Absolute directory to approve"), {
      target: { value: "/srv/team-skills" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Approve root" }));
    await waitFor(() => {
      expect(
        calls.some(
          (call) =>
            call.method === "POST" &&
            call.url === "/api/v1/approved-roots" &&
            JSON.stringify(call.body) === JSON.stringify({ path: "/srv/team-skills" }),
        ),
      ).toBe(true);
    });
  });

  it("surfaces server-side validation errors", async () => {
    renderPage({ addStatus: 400 });
    await screen.findByText("/opt/shared-skills");
    fireEvent.change(screen.getByLabelText("Absolute directory to approve"), {
      target: { value: "/" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Approve root" }));
    expect(await screen.findByText("a filesystem root cannot be approved")).toBeDefined();
  });

  it("removes an approved root", async () => {
    const calls = renderPage();
    await screen.findByText("/opt/shared-skills");
    fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    await waitFor(() => {
      expect(
        calls.some(
          (call) => call.method === "DELETE" && call.url === `/api/v1/approved-roots/${"r".repeat(64)}`,
        ),
      ).toBe(true);
    });
  });
});
