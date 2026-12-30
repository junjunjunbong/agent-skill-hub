import type { InventoryFilters } from "./features/inventory/joins.js";
import { Sidebar, type PageId } from "./components/Sidebar.js";
import { DashboardPage } from "./pages/DashboardPage.js";
import { AllInstancesPage } from "./pages/AllInstancesPage.js";
import { AllSkillsPage } from "./pages/AllSkillsPage.js";
import { InstancePage } from "./pages/InstancePage.js";
import { LibraryPage } from "./pages/LibraryPage.js";
import { LibrarySkillPage } from "./pages/LibrarySkillPage.js";
import { PlatformDetailPage } from "./pages/PlatformDetailPage.js";
import { PlatformsPage } from "./pages/PlatformsPage.js";
import { ProblemsPage } from "./pages/ProblemsPage.js";
import { ChangesPage } from "./pages/ChangesPage.js";
import { ProjectDetailPage } from "./pages/ProjectDetailPage.js";
import { ProjectsPage } from "./pages/ProjectsPage.js";
import { SkillVariantPage } from "./pages/SkillVariantPage.js";
import { PromptCenterPage } from "./pages/PromptCenterPage.js";
import { SettingsPage } from "./pages/SettingsPage.js";
import { hrefTo, useHashRoute, type Route } from "./lib/router.js";
import type { ProblemFilters, ProblemRuleFilter } from "./features/problems/model.js";
import type { ChangeFilter } from "./features/changes/model.js";

function routePageId(route: Route): PageId | null {
  if (route.page === "" || route.page === "dashboard") {
    return "dashboard";
  }
  if (
    route.page === "skills" ||
    route.page === "instances" ||
    route.page === "library" ||
    route.page === "platforms" ||
    route.page === "projects" ||
    route.page === "problems" ||
    route.page === "changes" ||
    route.page === "prompts" ||
    route.page === "settings"
  ) {
    return route.page;
  }
  return null;
}

function changeFilterFrom(route: Route): ChangeFilter {
  const kind = route.query.get("kind") ?? "";
  return kind === "added" ||
    kind === "removed" ||
    kind === "modified" ||
    kind === "moved" ||
    kind === "links" ||
    kind === "problems" ||
    kind === "visibility"
    ? kind
    : "";
}

function problemFiltersFrom(route: Route): Partial<ProblemFilters> {
  const severity = route.query.get("severity");
  const target = route.query.get("target");
  const rule = route.query.get("rule") ?? "";
  return {
    search: route.query.get("q") ?? "",
    severity: severity === "error" || severity === "warning" || severity === "info" ? severity : "",
    targetKind: target === "instance" || target === "root" ? target : "",
    ruleId: (/^H0(?:0[1-9]|1[0-5])$/.test(rule) || rule === "operational"
      ? rule
      : "") as ProblemRuleFilter,
  };
}

function inventoryFiltersFrom(route: Route): Partial<InventoryFilters> {
  const scope = route.query.get("scope");
  const status = route.query.get("status");
  const linkType = route.query.get("link");
  const sourceKind = route.query.get("source");
  return {
    search: route.query.get("q") ?? "",
    platformId: route.query.get("platform") ?? "",
    projectId: route.query.get("project") ?? "",
    scope:
      scope === "global" || scope === "project" || scope === "plugin" || scope === "custom"
        ? scope
        : "",
    status:
      status === "ok" || status === "error" || status === "warning" || status === "info"
        ? status
        : "",
    linkType:
      linkType === "directory" ||
      linkType === "symlink" ||
      linkType === "junction" ||
      linkType === "file" ||
      linkType === "unknown"
        ? linkType
        : "",
    sourceKind:
      sourceKind === "native" ||
      sourceKind === "shared" ||
      sourceKind === "plugin" ||
      sourceKind === "compatibility" ||
      sourceKind === "custom"
        ? sourceKind
        : "",
  };
}

function RouteView({ route }: { route: Route }) {
  if (route.page === "" || route.page === "dashboard") {
    return <DashboardPage />;
  }
  if (route.page === "skills") {
    const variantId = route.params[0];
    return variantId === undefined ? (
      <AllSkillsPage key={route.query.toString()} initialFilters={inventoryFiltersFrom(route)} />
    ) : (
      <SkillVariantPage variantId={variantId} />
    );
  }
  if (route.page === "instances") {
    const instanceId = route.params[0];
    return instanceId === undefined ? (
      <AllInstancesPage key={route.query.toString()} initialFilters={inventoryFiltersFrom(route)} />
    ) : (
      <InstancePage instanceId={instanceId} />
    );
  }
  if (route.page === "library") {
    const skillId = route.params[0];
    // Keyed, so that a confirmation given for one skill never carries over to another.
    return skillId === undefined ? (
      <LibraryPage />
    ) : (
      <LibrarySkillPage key={skillId} skillId={skillId} />
    );
  }
  if (route.page === "platforms") {
    const platformId = route.params[0];
    return platformId === undefined ? (
      <PlatformsPage />
    ) : (
      <PlatformDetailPage platformId={platformId} />
    );
  }
  if (route.page === "projects") {
    const projectId = route.params[0];
    return projectId === undefined ? <ProjectsPage /> : <ProjectDetailPage projectId={projectId} />;
  }
  if (route.page === "problems") {
    return <ProblemsPage key={route.query.toString()} initialFilters={problemFiltersFrom(route)} />;
  }
  if (route.page === "changes") {
    return (
      <ChangesPage
        key={route.query.toString()}
        initialFrom={route.query.get("from") ?? ""}
        initialTo={route.query.get("to") ?? ""}
        initialFilter={changeFilterFrom(route)}
      />
    );
  }
  if (route.page === "prompts") {
    return (
      <PromptCenterPage
        key={route.query.toString()}
        initialVariantId={route.query.get("variant") ?? ""}
        initialInstanceId={route.query.get("instance") ?? ""}
        initialAction={route.query.get("action") ?? "inspect"}
      />
    );
  }
  if (route.page === "settings") {
    return <SettingsPage />;
  }
  return (
    <div className="p-6">
      <h2 className="text-lg font-bold">Page not found</h2>
      <p className="mt-1 text-[13px] text-zinc-600">
        The local route <code className="rounded bg-zinc-200 px-1">{route.page}</code> does not
        exist.
      </p>
      <a href={hrefTo([])} className="mt-3 inline-block text-[13px] text-indigo-700 underline">
        Return to Dashboard
      </a>
    </div>
  );
}

export function App() {
  const route = useHashRoute();
  return (
    <div className="flex h-screen flex-col bg-zinc-100 text-zinc-900 md:flex-row">
      <a
        href="#main-content"
        className="sr-only z-50 rounded bg-white px-3 py-2 text-sm focus:not-sr-only focus:absolute focus:top-2 focus:left-2"
      >
        Skip to content
      </a>
      <Sidebar current={routePageId(route)} />
      <main id="main-content" className="min-h-0 min-w-0 flex-1 overflow-y-auto">
        <RouteView route={route} />
      </main>
    </div>
  );
}
