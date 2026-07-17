import { useRef, type ReactNode } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";

/**
 * Fixed-row-height virtualized list (plan §6.2 리스트 가상화): only the
 * visible window of rows is mounted, so 1,000+ instances stay scrollable
 * without jank (§17 Phase 3 exit criteria). The scroll container is the
 * list itself; pages give it a bounded height via flex layout.
 */
export function VirtualList<T>({
  items,
  rowHeight,
  renderRow,
  label,
}: {
  items: readonly T[];
  rowHeight: number;
  renderRow: (item: T, index: number) => ReactNode;
  /** Accessible name for the rowgroup container. */
  label: string;
}) {
  const parentRef = useRef<HTMLDivElement>(null);
  const virtualizer = useVirtualizer({
    count: items.length,
    getScrollElement: () => parentRef.current,
    estimateSize: () => rowHeight,
    // Gives SSR/jsdom and the first browser paint a useful viewport before
    // ResizeObserver reports the actual container size.
    initialRect: { width: 0, height: 480 },
    overscan: 10,
  });

  return (
    <div
      ref={parentRef}
      role="rowgroup"
      aria-label={label}
      className="min-h-0 flex-1 overflow-y-auto"
    >
      <div style={{ height: virtualizer.getTotalSize(), position: "relative", width: "100%" }}>
        {virtualizer.getVirtualItems().map((virtualRow) => {
          const item = items[virtualRow.index];
          if (item === undefined) {
            return null;
          }
          return (
            <div
              key={virtualRow.key}
              data-index={virtualRow.index}
              style={{
                position: "absolute",
                top: 0,
                left: 0,
                width: "100%",
                height: `${virtualRow.size}px`,
                transform: `translateY(${virtualRow.start}px)`,
              }}
            >
              {renderRow(item, virtualRow.index)}
            </div>
          );
        })}
      </div>
    </div>
  );
}
