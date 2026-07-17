export type PageId = "dashboard" | "platforms";

interface NavEntry {
  id: PageId | null;
  label: string;
  phase?: string;
}

// Full navigation from plan §6.1; screens for later phases are visible but
// disabled so the product shape stays honest about what exists today.
const NAV_ENTRIES: NavEntry[] = [
  { id: "dashboard", label: "Dashboard" },
  { id: null, label: "All Skills", phase: "Phase 2-3" },
  { id: null, label: "All Instances", phase: "Phase 2-3" },
  { id: "platforms", label: "Platforms" },
  { id: null, label: "Projects", phase: "Phase 2-3" },
  { id: null, label: "Problems", phase: "Phase 4" },
  { id: null, label: "Changes", phase: "Phase 4" },
  { id: null, label: "Prompt Center", phase: "Phase 5" },
  { id: null, label: "Settings", phase: "Phase 2+" },
];

export function Sidebar({
  current,
  onNavigate,
}: {
  current: PageId;
  onNavigate: (page: PageId) => void;
}) {
  return (
    <aside className="flex w-56 shrink-0 flex-col border-r border-zinc-800 bg-zinc-950 text-zinc-300">
      <div className="px-4 py-5">
        <h1 className="text-sm font-bold tracking-wide text-white">Agent Skill Hub</h1>
        <p className="mt-1 text-[11px] text-zinc-500">localhost only · read-only MVP</p>
      </div>
      <nav aria-label="Main navigation" className="flex-1 px-2">
        <ul className="space-y-0.5">
          {NAV_ENTRIES.map((entry) => (
            <li key={entry.label}>
              {entry.id !== null ? (
                <button
                  type="button"
                  onClick={() => onNavigate(entry.id as PageId)}
                  aria-current={current === entry.id ? "page" : undefined}
                  className={`w-full rounded px-3 py-1.5 text-left text-[13px] ${
                    current === entry.id
                      ? "bg-zinc-800 font-semibold text-white"
                      : "hover:bg-zinc-900 hover:text-white"
                  }`}
                >
                  {entry.label}
                </button>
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
      <div className="px-4 py-3 text-[10px] text-zinc-600">v0.1.0-dev · Apache-2.0</div>
    </aside>
  );
}
