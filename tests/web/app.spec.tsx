// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { PlatformsResponse } from "../../src/shared/contracts/platforms.js";
import { App } from "../../src/web/App.js";

const payload: PlatformsResponse = {
  os: "darwin",
  homeDir: "/Users/test",
  generatedAt: "2026-07-17T00:00:00.000Z",
  platforms: [
    {
      id: "claude-code",
      displayName: "Claude Code",
      category: "coding",
      builtin: true,
      enabledByDefault: true,
      sharedRootGroup: null,
      detection: "detected",
      globalRoots: [
        {
          rootId: "a".repeat(64),
          template: "$HOME/.claude/skills",
          expandedPath: "/Users/test/.claude/skills",
          os: ["darwin", "linux", "win32"],
          priority: 100,
          status: "exists-with-skills",
          linkType: "directory",
          realPath: "/Users/test/.claude/skills",
          skillDirCount: 3,
          sharedWithPlatformIds: [],
        },
      ],
      projectRootPatterns: [".claude/skills"],
    },
    {
      id: "my-agent",
      displayName: "My Agent",
      category: "custom",
      builtin: false,
      enabledByDefault: true,
      sharedRootGroup: null,
      detection: "not-detected",
      globalRoots: [],
      projectRootPatterns: [],
    },
  ],
  scanRoots: [
    {
      rootId: "b".repeat(64),
      path: "/Users/test/.agents/skills",
      realPath: "/Users/test/.agents/skills",
      status: "exists-with-skills",
      scannable: true,
      platformIds: ["codex", "warp"],
      sourceLabel: "Central Skills",
    },
  ],
};

function renderApp() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <App />
    </QueryClientProvider>,
  );
}

describe("App", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("renders the dashboard with registry stats and shared roots", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify(payload), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
      ),
    );

    renderApp();
    expect(await screen.findByText("Unique scan roots")).toBeDefined();
    expect(await screen.findByText("Central Skills")).toBeDefined();
    expect(screen.getByText(/codex, warp/)).toBeDefined();
  });

  it("navigates to Platforms and renders one card per platform", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify(payload), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
      ),
    );

    renderApp();
    fireEvent.click(screen.getByRole("button", { name: "Platforms" }));
    expect(await screen.findByText("Claude Code")).toBeDefined();
    expect(screen.getByText("My Agent")).toBeDefined();
    expect(screen.getByText("Delete custom platform")).toBeDefined();
    expect(screen.getByText("$HOME/.claude/skills")).toBeDefined();
  });

  it("shows the API error instead of hiding failures", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify({ error: "boom", message: "backend unavailable" }), {
            status: 500,
            headers: { "content-type": "application/json" },
          }),
      ),
    );

    renderApp();
    expect(await screen.findByRole("alert")).toBeDefined();
    expect(screen.getByText(/backend unavailable/)).toBeDefined();
  });
});
