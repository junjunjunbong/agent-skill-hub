// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ApprovedRootsResponse } from "../../src/shared/contracts/approved-roots.js";
import type {
  PermissionGrantDto,
  PermissionsResponse,
} from "../../src/shared/contracts/permissions.js";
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

const emptyPermissions: PermissionsResponse = {
  policyVersion: 0,
  grants: [],
  recoveredFromCorruption: false,
};

const grant: PermissionGrantDto = {
  id: "grant/1",
  rootPath: "/srv/team-skills",
  realPath: "/srv/team-skills",
  liveRealPath: "/srv/team-skills",
  exists: true,
  repointed: false,
  permissions: ["scan", "archive-owned"],
  grantedAt: "2026-07-17T00:00:00.000Z",
  note: "team archive cleanup",
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function renderPage({
  addStatus = 201,
  permissions = emptyPermissions,
  permissionsStatus = 200,
  grantStatus = 201,
  revokeStatus = 204,
}: {
  addStatus?: number;
  permissions?: PermissionsResponse;
  permissionsStatus?: number;
  grantStatus?: number;
  revokeStatus?: number;
} = {}) {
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
      if (url === "/api/v1/permissions" && method === "GET") {
        return permissionsStatus === 200
          ? jsonResponse(permissions)
          : jsonResponse({ error: "internal", message: "policy unreadable" }, permissionsStatus);
      }
      if (url === "/api/v1/permissions/grants" && method === "POST") {
        return grantStatus === 201
          ? jsonResponse({ policyVersion: permissions.policyVersion + 1, grant }, 201)
          : jsonResponse(
              { error: "root-too-broad", message: "a filesystem root cannot be granted" },
              grantStatus,
            );
      }
      if (url.startsWith("/api/v1/permissions/grants/") && method === "DELETE") {
        return revokeStatus === 204
          ? new Response(null, { status: 204 })
          : jsonResponse({ error: "grant-not-found", message: "no such grant" }, revokeStatus);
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

describe("SettingsPage operation grants", () => {
  const pathInput = () => screen.getByLabelText<HTMLInputElement>("Absolute directory for grant");
  const noteInput = () => screen.getByLabelText<HTMLInputElement>("Note (optional)");
  const permissionBox = (code: string) =>
    screen.getByRole<HTMLInputElement>("checkbox", { name: new RegExp(` ${code}$`) });
  const confirmBox = () =>
    screen.getByLabelText<HTMLInputElement>(
      "I confirm granting these permissions on this directory",
    );
  const submitButton = () =>
    screen.getByRole<HTMLButtonElement>("button", { name: "Grant permissions" });

  it("lists active grants with policy version, permissions, note, and status badges", async () => {
    renderPage({
      permissions: {
        policyVersion: 2,
        recoveredFromCorruption: false,
        grants: [
          grant,
          {
            ...grant,
            id: "grant-2",
            rootPath: "/srv/linked-skills",
            realPath: "/srv/original",
            liveRealPath: "/srv/elsewhere",
            repointed: true,
            permissions: ["unlink-owned"],
            note: undefined,
          },
          {
            ...grant,
            id: "grant-3",
            rootPath: "/srv/gone",
            realPath: "/srv/gone",
            liveRealPath: null,
            exists: false,
            permissions: ["restore-owned"],
            note: undefined,
          },
        ],
      },
    });
    expect(await screen.findByText("policy v2")).toBeDefined();
    const rows = within(screen.getByRole("list", { name: "Active grants" }));
    const rowOf = (path: string) => within(rows.getByText(path).closest("li")!);

    const available = rowOf("/srv/team-skills");
    expect(available.getByText("available")).toBeDefined();
    expect(available.getByText("scan")).toBeDefined();
    expect(available.getByText("archive-owned")).toBeDefined();
    expect(available.getByText("team archive cleanup")).toBeDefined();
    expect(available.queryByText("repointed")).toBeNull();

    const repointed = rowOf("/srv/linked-skills");
    expect(repointed.getByText("repointed").className).toContain("amber");
    expect(repointed.queryByText("available")).toBeNull();
    expect(repointed.getByText("/srv/original")).toBeDefined();
    expect(repointed.getByText("/srv/elsewhere")).toBeDefined();
    expect(repointed.getByText("unlink-owned")).toBeDefined();

    const missing = rowOf("/srv/gone");
    expect(missing.getByText("missing").className).toContain("red");
    expect(missing.queryByText("available")).toBeNull();
  });

  it("explains the empty state without a corruption banner", async () => {
    renderPage();
    expect(await screen.findByText(/No explicit grants exist/)).toBeDefined();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("shows a recovery banner when permissions.json was corrupted", async () => {
    renderPage({ permissions: { ...emptyPermissions, recoveredFromCorruption: true } });
    const banner = await screen.findByRole("alert");
    expect(banner.textContent).toContain(
      "permissions.json was corrupted, backed up, and reset to empty",
    );
    expect(banner.textContent).toContain("No operations are authorized");
  });

  it("requires path, permission, and confirmation, then submits and resets", async () => {
    const calls = renderPage();
    await screen.findByText("policy v0");
    const boxes = screen.getAllByRole<HTMLInputElement>("checkbox");
    expect(boxes).toHaveLength(9);
    expect(boxes.every((box) => !box.checked)).toBe(true);
    expect(submitButton().disabled).toBe(true);

    // Each requirement alone is not enough: drop one at a time from a full form.
    fireEvent.change(pathInput(), { target: { value: "  /srv/team-skills  " } });
    expect(submitButton().disabled).toBe(true);
    fireEvent.click(permissionBox("unlink-owned"));
    expect(submitButton().disabled).toBe(true);
    fireEvent.click(confirmBox());
    expect(submitButton().disabled).toBe(false);
    fireEvent.click(permissionBox("unlink-owned"));
    expect(submitButton().disabled).toBe(true);
    fireEvent.click(permissionBox("unlink-owned"));
    fireEvent.click(permissionBox("archive-owned"));
    fireEvent.change(pathInput(), { target: { value: "   " } });
    expect(submitButton().disabled).toBe(true);
    fireEvent.submit(screen.getByRole("form", { name: "Create operation grant" }));
    expect(calls.some((call) => call.method === "POST")).toBe(false);

    fireEvent.change(pathInput(), { target: { value: "  /srv/team-skills  " } });
    fireEvent.change(noteInput(), { target: { value: "cleanup" } });
    expect(noteInput().maxLength).toBe(256);
    fireEvent.click(submitButton());

    await waitFor(() => expect(pathInput().value).toBe(""));
    const posts = calls.filter((call) => call.method === "POST");
    expect(posts).toEqual([
      {
        url: "/api/v1/permissions/grants",
        method: "POST",
        body: {
          rootPath: "/srv/team-skills",
          permissions: ["archive-owned", "unlink-owned"],
          note: "cleanup",
          confirm: true,
        },
      },
    ]);
    expect(noteInput().value).toBe("");
    expect(screen.getAllByRole<HTMLInputElement>("checkbox").every((box) => !box.checked)).toBe(
      true,
    );
    expect(submitButton().disabled).toBe(true);
    // Success refetches the policy.
    expect(calls.filter((call) => call.url === "/api/v1/permissions")).toHaveLength(2);
  });

  it("surfaces a server validation error and keeps the form", async () => {
    renderPage({ grantStatus: 400 });
    await screen.findByText("policy v0");
    fireEvent.change(pathInput(), { target: { value: "/" } });
    fireEvent.click(permissionBox("archive-owned"));
    fireEvent.click(confirmBox());
    fireEvent.click(submitButton());
    expect((await screen.findByRole("alert")).textContent).toBe(
      "a filesystem root cannot be granted",
    );
    expect(pathInput().value).toBe("/");
    expect(permissionBox("archive-owned").checked).toBe(true);
  });

  it("revokes a grant by its encoded id", async () => {
    const calls = renderPage({
      permissions: { ...emptyPermissions, policyVersion: 1, grants: [grant] },
    });
    fireEvent.click(await screen.findByRole("button", { name: "Revoke" }));
    await waitFor(() => {
      expect(
        calls.some(
          (call) => call.method === "DELETE" && call.url === "/api/v1/permissions/grants/grant%2F1",
        ),
      ).toBe(true);
    });
  });

  it("surfaces a failed revoke", async () => {
    renderPage({
      permissions: { ...emptyPermissions, policyVersion: 1, grants: [grant] },
      revokeStatus: 404,
    });
    fireEvent.click(await screen.findByRole("button", { name: "Revoke" }));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Could not revoke grant: no such grant",
    );
  });

  it("keeps approved roots usable when permissions fail to load", async () => {
    renderPage({ permissionsStatus: 500 });
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Failed to load operation grants: policy unreadable",
    );
    expect(screen.getByText("/opt/shared-skills")).toBeDefined();
    expect(screen.getByRole("button", { name: "Approve root" })).toBeDefined();
    expect(screen.queryByText(/No explicit grants exist/)).toBeNull();
  });
});
