// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ChangesPage } from "../../src/web/pages/ChangesPage.js";
import { changeRows, filterChangeRows } from "../../src/web/features/changes/model.js";
import {
  changesFixture,
  scanHistoryFixture,
  snapshotDiffFixture,
} from "../helpers/change-fixtures.js";

function response(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function renderPage() {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === "/api/v1/scans") {
        return response(scanHistoryFixture);
      }
      if (url.startsWith("/api/v1/changes?")) {
        return response(changesFixture);
      }
      return new Response("not found", { status: 404 });
    }),
  );
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <ChangesPage />
    </QueryClientProvider>,
  );
}

describe("Changes", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("normalizes all diff categories and composes category plus search filters", () => {
    const rows = changeRows(snapshotDiffFixture);
    expect(rows).toHaveLength(9);
    expect(new Set(rows.map((row) => row.kind))).toEqual(
      new Set([
        "added",
        "removed",
        "modified",
        "moved",
        "link-added",
        "link-removed",
        "problem-new",
        "problem-resolved",
        "visibility",
      ]),
    );
    expect(filterChangeRows(rows, "problems", "broken").map((row) => row.id)).toEqual([
      "problem-new:new-problem",
    ]);
    expect(filterChangeRows(rows, "links", "/source")).toHaveLength(2);
  });

  it("renders history, snapshot selectors, summary filters and virtualized comparison rows", async () => {
    renderPage();
    expect(await screen.findByRole("heading", { name: "Changes" })).toBeDefined();
    expect(screen.getByRole("list", { name: "Snapshot history" }).children).toHaveLength(2);
    expect(screen.getByLabelText("Base snapshot")).toBeDefined();
    expect(screen.getByLabelText("Target snapshot")).toBeDefined();
    expect(await screen.findByRole("table", { name: "Snapshot changes" })).toBeDefined();
    expect(
      (screen.getByRole("button", { name: "Export diff JSON" }) as HTMLButtonElement).disabled,
    ).toBe(false);
    const problems = screen.getByRole("button", { name: "Problems: 2 changes" });
    fireEvent.click(problems);
    expect(problems.getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("rowgroup", { name: "Change rows" })).toBeDefined();
  });
});
