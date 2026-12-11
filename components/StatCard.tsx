export function StatCard({
  label,
  value,
  sub,
  stages,
  tone = "normal",
}: {
  label: string;
  value: string;
  sub?: string;
  /**
   * Named states, one of which is current. Shown instead of `sub`.
   *
   * `active` null means we do not know — every segment stays muted
   * rather than one of them claiming to be true. A card that asserts
   * "idle" when the pack has told us nothing is worse than one that
   * admits it has no reading.
   */
  stages?: { labels: string[]; active: string | null };
  tone?: "normal" | "warn" | "crit";
}) {
  const toneCls =
    tone === "crit"
      ? "border-crit/40 bg-crit-bg"
      : tone === "warn"
        ? "border-warn/40 bg-warn-bg"
        : "border-line bg-white";
  return (
    <div className={`rounded-xl border p-4 shadow-sm ${toneCls}`}>
      <div className="text-xs font-medium uppercase tracking-wide text-ink-3">{label}</div>
      <div className="mt-1 text-2xl font-semibold tabular-nums text-ink">{value}</div>
      {stages ? (
        // Wraps rather than stretches: at six cards across, three equal
        // segments would squeeze "discharging" out of its box. Two lines
        // on a narrow screen is better than a clipped word.
        <div className="mt-1.5 flex flex-wrap gap-1" role="group" aria-label={`${label} state`}>
          {stages.labels.map((s) => {
            const on = s === stages.active;
            return (
              <span
                key={s}
                aria-current={on ? "true" : undefined}
                className={
                  "whitespace-nowrap rounded px-1.5 py-0.5 text-[10px] font-medium capitalize " +
                  (on
                    ? "bg-brand text-white"
                    : "bg-surface-2 text-ink-3 ring-1 ring-inset ring-line")
                }
              >
                {s}
              </span>
            );
          })}
        </div>
      ) : (
        sub && <div className="mt-0.5 text-xs text-ink-2">{sub}</div>
      )}
    </div>
  );
}
