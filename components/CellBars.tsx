/**
 * One bar per cell.
 *
 * Height is absolute: the bar runs from the pack's over-discharge cut-off at
 * the bottom to its over-charge cut-off at the top, so a full bar means the
 * cell is at the ceiling the BMS will trip on. Each pack is scaled against
 * the limits it reports, not a constant.
 *
 * Colour still carries imbalance — deviation from the pack average — because
 * the absolute scale cannot show it. A 7 mV spread is invisible in a 1.45 V
 * window, which is the point of the window, and the reason the colour key is
 * still deviation-based.
 *
 * When a pack has not reported usable limits the bars fall back to the old
 * spread scaling, and say so, rather than inventing a window.
 */
import { cellHeightPct, cellScale, type CellScale } from "@/lib/cell-scale";
import type { ReportedSetpoints } from "@/lib/bms-setpoints";

export function CellBars({
  cells,
  silent,
  setpoints,
}: {
  cells: number[];
  silent: number[];
  setpoints?: ReportedSetpoints | null;
}) {
  if (!cells.length) {
    return (
      <p className="text-sm text-ink-3">
        This device is not sending per-cell voltages (payload schema 1).
      </p>
    );
  }
  const live = cells.filter((v) => v > 0);
  const avg = live.reduce((a, b) => a + b, 0) / live.length;
  const min = Math.min(...live);
  const max = Math.max(...live);
  const scale = cellScale(setpoints);
  // Fallback only: scale to at least ±20 mV so a well-balanced pack doesn't
  // look alarming.
  const half = Math.max((max - min) / 2, 0.02);

  const height = (v: number, s: CellScale | null) =>
    s ? cellHeightPct(v, s) : 50 + ((v - avg) / half) * 45;

  return (
    <div>
      <div
        className="grid gap-1.5"
        style={{ gridTemplateColumns: `repeat(auto-fill, minmax(${cells.length > 32 ? 30 : 42}px, 1fr))` }}
      >
        {cells.map((v, i) => {
          const n = i + 1;
          const dead = silent.includes(n) || v <= 0;
          const devMv = Math.round((v - avg) * 1000);
          const absDev = Math.abs(devMv);
          const past = scale ? v >= scale.highV || v <= scale.lowV : false;
          const color = dead
            ? "bg-crit"
            : past
              ? "bg-crit"
              : absDev > 30
                ? "bg-crit"
                : absDev > 10
                  ? "bg-warn"
                  : v === max
                    ? "bg-brand-dark"
                    : v === min
                      ? "bg-brand-light"
                      : "bg-brand-mid";
          const h = dead ? 100 : height(v, scale);
          const title = dead
            ? `Cell ${n}: no reading`
            : `Cell ${n}: ${v.toFixed(3)} V (${devMv >= 0 ? "+" : ""}${devMv} mV from average)` +
              (scale ? `, ${cellHeightPct(v, scale).toFixed(0)}% of ${scale.lowV.toFixed(2)}–${scale.highV.toFixed(2)} V` : "");
          return (
            <div key={n} className="flex flex-col items-center" title={title}>
              <div className="flex h-24 w-full items-end rounded bg-surface-2">
                <div className={`w-full rounded ${color}`} style={{ height: `${Math.max(4, Math.min(100, h))}%` }} />
              </div>
              <div className="mt-1 text-[10px] font-medium text-ink-3">{n}</div>
              <div className="text-[10px] tabular-nums text-ink-2">{dead ? "0 V" : (v * 1000).toFixed(0)}</div>
            </div>
          );
        })}
      </div>
      <div className="mt-3 flex flex-wrap gap-x-4 gap-y-1 text-xs text-ink-2">
        <span><span className="mr-1 inline-block h-2 w-2 rounded-sm bg-brand-dark" />highest</span>
        <span><span className="mr-1 inline-block h-2 w-2 rounded-sm bg-brand-light" />lowest</span>
        <span><span className="mr-1 inline-block h-2 w-2 rounded-sm bg-warn" />&gt;10 mV from average</span>
        <span><span className="mr-1 inline-block h-2 w-2 rounded-sm bg-crit" />&gt;30 mV, past a cut-off, or no reading</span>
        <span className="text-ink-3">values in mV</span>
      </div>
      <p className="mt-1 text-xs text-ink-3">
        {scale ? (
          <>
            Bar height runs from the over-discharge cut-off ({scale.lowV.toFixed(2)} V) to the
            over-charge cut-off ({scale.highV.toFixed(2)} V), as this pack reports them. Full bar
            means the cell is at the ceiling the BMS trips on. Imbalance is in the colour, not the
            height.
          </>
        ) : (
          <>
            This pack has not reported usable cut-offs, so bar height falls back to showing each
            cell&rsquo;s offset from the pack average rather than its distance from a trip.
          </>
        )}
      </p>
    </div>
  );
}
