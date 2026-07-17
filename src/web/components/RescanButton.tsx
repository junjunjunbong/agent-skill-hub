import { useEffect, useState } from "react";
import { useRunScan } from "../features/inventory/useInventory.js";

export function RescanButton() {
  const runScan = useRunScan();
  const [, setTick] = useState(0);
  useEffect(() => {
    if (!runScan.isPending) {
      return undefined;
    }
    const timer = window.setInterval(() => setTick((value) => value + 1), 100);
    return () => window.clearInterval(timer);
  }, [runScan.isPending]);
  const elapsedMs = runScan.isPending ? Math.max(0, Date.now() - runScan.submittedAt) : 0;

  return (
    <span className="inline-flex items-center gap-2">
      <button
        type="button"
        onClick={() => runScan.mutate()}
        disabled={runScan.isPending}
        className="rounded border border-zinc-300 bg-white px-3 py-1.5 text-[12px] font-semibold text-zinc-700 hover:bg-zinc-100 disabled:opacity-50"
      >
        {runScan.isPending ? `Scanning… ${(elapsedMs / 1000).toFixed(1)}s` : "Rescan"}
      </button>
      <span className="sr-only" role="status" aria-live="polite">
        {runScan.isPending ? "Filesystem scan in progress" : ""}
      </span>
      {runScan.isError && (
        <span role="alert" className="text-[12px] text-red-700">
          {runScan.error.message}
        </span>
      )}
    </span>
  );
}
