import { hrefTo } from "../lib/router.js";

export type PageId =
  "dashboard" | "skills" | "instances" | "platforms" | "projects" | "problems" | "changes";

interface NavEntry {
  id: PageId | null;
  label: string;
  phase?: string;
}

// Full navigation from plan §6.1; screens for later phases are visible but
// disabled so the product shape stays honest about what exists today.
const NAV_ENTRIES: NavEntry[] = [
  { id: "dashboard", label: "Dashboard" },
  { id: "skills", label: "All Skills" },
  { id: "instances", label: "All Instances" },
  { id: "platforms", label: "Platforms" },
  { id: "projects", label: "Projects" },
  { id: "problems", label: "Problems" },
  { id: "changes", label: "Changes" },
  { id: null, label: "Prompt Center", phase: "Phase 5" },
  { id: null, label: "Settings", phase: "Phase 2+" },
];

export function Sidebar({ current }: { current: PageId | null }) {
  return (
    <aside className="flex w-full shrink-0 flex-col border-b border-zinc-800 bg-zinc-950 text-zinc-300 md:w-56 md:border-r md:border-b-0">
      <div className="px-4 py-3 md:py-5">
        <h1 className="text-sm font-bold tracking-wide text-white">Agent Skill Hub</h1>
        <p className="mt-1 hidden text-[11px] text-zinc-500 sm:block">
          localhost only · read-only MVP
        </p>
      </div>
      <nav
        aria-label="Main navigation"
        className="min-w-0 flex-1 overflow-x-auto px-2 pb-2 md:pb-0"
      >
        <ul className="flex min-w-max gap-1 md:block md:min-w-0 md:space-y-0.5">
          {NAV_ENTRIES.map((entry) => (
            <li key={entry.label} className="shrink-0">
              {entry.id !== null ? (
                <a
                  href={entry.id === "dashboard" ? hrefTo([]) : hrefTo([entry.id])}
                  aria-current={current === entry.id ? "page" : undefined}
                  className={`block w-full rounded px-3 py-1.5 text-left text-[13px] ${
                    current === entry.id
                      ? "bg-zinc-800 font-semibold text-white"
                      : "hover:bg-zinc-900 hover:text-white"
                  }`}
                >
                  {entry.label}
                </a>
              ) : (
                <span
                  aria-disabled="true"
                  title={`Coming in ${entry.phase ?? "a later phase"}`}
                  className="flex w-full items-center justify-between px-3 py-1.5 text-left text-[13px] text-zinc-600"
                >
                  {entry.label}
                  <span className="text-[10px] text-zinc-700">{entry.phase}</span>
                </span>
              )}
            </li>
          ))}
        </ul>
      </nav>
      <div className="hidden px-4 py-3 text-[10px] text-zinc-600 md:block">
        v0.2.0-dev · Apache-2.0
      </div>
    </aside>
  );
}
