import { useRunScan } from "../features/inventory/useInventory.js";

/**
 * Shown when no snapshot exists yet (list APIs return scanId: null). The
 * full Rescan button with progress reporting is Phase 4; this is the
 * minimal first-run affordance so the inventory is reachable at all.
 */
export function EmptyScanState({ subject }: { subject: string }) {
  const runScan = useRunScan();
  return (
    <div className="mt-10 flex flex-col items-center rounded-lg border border-dashed border-zinc-300 bg-white px-6 py-10 text-center">
      <h3 className="text-sm font-bold text-zinc-800">No scan yet</h3>
      <p className="mt-1 max-w-md text-[13px] text-zinc-500">
        {subject} will appear here after the first scan of your platform roots and approved
        projects.
      </p>
      <button
        type="button"
        onClick={() => runScan.mutate()}
        disabled={runScan.isPending}
        className="mt-4 rounded bg-zinc-900 px-4 py-2 text-[13px] font-semibold text-white hover:bg-zinc-700 disabled:opacity-50"
      >
        {runScan.isPending ? "Scanning…" : "Run first scan"}
      </button>
      {runScan.isError && (
        <p role="alert" className="mt-2 text-[12px] text-red-700">
          Scan failed: {runScan.error.message}
        </p>
      )}
    </div>
  );
}
