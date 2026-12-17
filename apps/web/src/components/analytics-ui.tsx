"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { cx } from "@/components/ui.tsx";

// What Kuriko's Analytics pages are made of: a tool's own (tools/[id]/analytics-view.tsx) and the one
// across every tool (admin/analytics). Kept in one place so both look and behave the same.

export function Stat({ label, value, children, cell }: { label: string; value: ReactNode; children: ReactNode; cell: number }) {
  return (
    <div className={cx("flex flex-col gap-1 p-4 sm:p-5", cell % 2 === 1 && "border-l", cell >= 2 && "border-t md:border-t-0", cell === 2 && "md:border-l")}>
      <p className="text-xs text-muted-foreground">{label}</p>
      <p className="text-3xl font-semibold tracking-tight">{value}</p>
      <div className="text-xs text-muted-foreground">{children}</div>
    </div>
  );
}

// ---------------------------------------------------------------- over time

type Range = "30d" | "12w";

export type Bar = { day: string; people: number; first: number };
/** Something that happened on a day, marked on the chart: a new version, a new tool. */
export type Mark = { day: string; at: string; label: string; rollback?: boolean };

/**
 * People a day (30 days) or a week (12 weeks), each bar split into returning and first-time, with
 * marks for what happened. Hover, or the arrow keys, read each bar; it can show as a table too.
 */
export function UsageChart({ title, daily, weekly, marks, legend, nobody, delay = "0.1s" }: {
  title: string;
  daily: Bar[];
  weekly: Bar[];
  marks: Mark[];
  /** What the bar's parts and the marks are called. */
  legend: { returning: string; first: string; mark: string };
  /** The start of "Nobody used it in the last 30 days". */
  nobody: string;
  delay?: string;
}) {
  const [range, setRange] = useState<Range>("30d");
  const [active, setActive] = useState<number | null>(null);
  const [table, setTable] = useState(false);
  const bars = range === "30d" ? daily.slice(-30) : weekly.slice(-12);
  const max = Math.max(1, ...bars.map((b) => b.people));
  const ticks = niceTicks(max);
  const top = ticks.at(-1)!;
  // Each release on the bar that covers its day.
  const releasesAt = (k: number) => {
    const end = bars[k]!.day;
    const start = range === "30d" ? end : shift(end, -6);
    return marks.filter((r) => r.day >= start && r.day <= end);
  };
  const label = (day: string) => (range === "30d" ? fmtDay(day, { weekday: "short", day: "numeric", month: "short" }) : `Week to ${fmtDay(day, { day: "numeric", month: "short" })}`);
  const shown = active ?? null;
  const quiet = bars.every((b) => b.people === 0);
  const other = range === "30d" ? weekly.slice(-12) : daily.slice(-30);
  const otherHas = other.some((b) => b.people > 0);

  return (
    <section className="kuriko-rise mt-6 rounded-xl border p-4 sm:p-6" style={{ ["--d" as string]: delay }}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-sm font-medium">{title}</h2>
          <div className="mt-1.5 flex items-center gap-4 text-xs text-muted-foreground">
            <span className="flex items-center gap-1.5"><span className="size-2 rounded-[2px] bg-chart-returning" /> {legend.returning}</span>
            <span className="flex items-center gap-1.5"><span className="size-2 rounded-[2px] bg-chart-first" /> {legend.first}</span>
            {marks.length > 0 && <span className="flex items-center gap-1.5"><span className="size-1.5 rounded-full bg-foreground/50" /> {legend.mark}</span>}
          </div>
        </div>
        <Segmented value={range} onChange={(r) => (setRange(r), setActive(null))} options={[["30d", "30 days"], ["12w", "12 weeks"]]} />
      </div>

      <div
        className="relative mt-6 outline-none focus-visible:ring-3 focus-visible:ring-ring/40 rounded-md"
        tabIndex={0}
        role="group"
        aria-label={`${title} ${range === "30d" ? "each day for 30 days" : "each week for 12 weeks"}. Use the arrow keys to read each ${range === "30d" ? "day" : "week"}.`}
        onKeyDown={(e) => {
          if (e.key === "ArrowRight") setActive((a) => Math.min(bars.length - 1, (a ?? -1) + 1));
          else if (e.key === "ArrowLeft") setActive((a) => Math.max(0, (a ?? bars.length) - 1));
          else if (e.key === "Escape") setActive(null);
          else return;
          e.preventDefault();
        }}
        onBlur={() => setActive(null)}
        onPointerLeave={() => setActive(null)}
      >
        <div className="flex h-44 gap-3">
          {/* The axis: a few round numbers, hairlines behind the bars. */}
          <div className="relative w-6 shrink-0 text-right text-[11px] text-muted-foreground tabular-nums">
            {ticks.map((t) => (
              <span key={t} className="absolute right-0 leading-none" style={{ bottom: `${(t / top) * 100}%`, transform: "translateY(50%)" }}>{t}</span>
            ))}
          </div>
          <div className="relative flex-1">
            {ticks.map((t) => (
              <div key={t} aria-hidden className="absolute inset-x-0 h-px bg-border" style={{ bottom: `${(t / top) * 100}%` }} />
            ))}
            <div className="absolute inset-0 flex items-end">
              {bars.map((b, k) => {
                const returning = b.people - b.first;
                const rel = releasesAt(k);
                return (
                  <div
                    key={b.day}
                    className="relative flex h-full flex-1 cursor-default items-end justify-center"
                    onPointerEnter={() => setActive(k)}
                  >
                    {rel.length > 0 && (
                      <>
                        <span aria-hidden className="absolute inset-y-0 left-1/2 w-px bg-foreground/10" />
                        <span aria-hidden className="absolute -top-1 left-1/2 size-1.5 -translate-x-1/2 rounded-full bg-foreground/50 ring-2 ring-background" />
                      </>
                    )}
                    <div
                      className={cx("relative flex w-[62%] max-w-6 flex-col gap-[2px] transition-[height,opacity] duration-500", shown !== null && shown !== k && "opacity-45")}
                      style={{ height: `${(b.people / top) * 100}%` }}
                    >
                      {b.first > 0 && <div className="min-h-[2px] rounded-t-[4px] bg-chart-first" style={{ flexGrow: b.first }} />}
                      {returning > 0 && <div className={cx("min-h-[2px] bg-chart-returning", b.first === 0 && "rounded-t-[4px]")} style={{ flexGrow: returning }} />}
                    </div>
                  </div>
                );
              })}
            </div>
            {quiet && (
              <div className="absolute inset-0 flex items-center justify-center">
                <div className="rounded-lg border bg-background/90 px-4 py-3 text-center shadow-xs backdrop-blur-sm">
                  <p className="text-sm font-medium">{nobody} in the last {range === "30d" ? "30 days" : "12 weeks"}</p>
                  {otherHas && range === "30d" && (
                    <button type="button" onClick={() => setRange("12w")} className="mt-1 text-xs text-muted-foreground underline-offset-4 hover:text-foreground hover:underline">
                      See the last 12 weeks
                    </button>
                  )}
                </div>
              </div>
            )}
            {!quiet && shown !== null && bars[shown] && (
              <Tooltip x={(shown + 0.5) / bars.length}>
                <p className="text-[11px] text-muted-foreground">{label(bars[shown].day)}</p>
                <p className="mt-1 text-sm font-semibold">{bars[shown].people === 0 ? "Nobody" : `${bars[shown].people} ${bars[shown].people === 1 ? "person" : "people"}`}</p>
                {bars[shown].people > 0 && (
                  <div className="mt-1 space-y-0.5 text-xs">
                    <TooltipRow color="bg-chart-returning" value={bars[shown].people - bars[shown].first} label={legend.returning.toLowerCase()} />
                    <TooltipRow color="bg-chart-first" value={bars[shown].first} label={legend.first.toLowerCase()} />
                  </div>
                )}
                {releasesAt(shown).map((r) => (
                  <p key={r.at} className="mt-1.5 max-w-52 border-t pt-1.5 text-xs text-muted-foreground">
                    {r.rollback ? "↩ " : "● "}<span className="text-foreground">{r.label}</span>
                  </p>
                ))}
              </Tooltip>
            )}
          </div>
        </div>
        <div className="mt-2 flex justify-between pl-9 text-[11px] text-muted-foreground">
          <span>{fmtDay(bars[0]!.day, { day: "numeric", month: "short" })}</span>
          <span>{fmtDay(bars[Math.floor(bars.length / 2)]!.day, { day: "numeric", month: "short" })}</span>
          <span>{range === "30d" ? "Today" : "This week"}</span>
        </div>
      </div>

      <button type="button" onClick={() => setTable((t) => !t)} className="mt-4 text-xs text-muted-foreground underline-offset-4 hover:text-foreground hover:underline">
        {table ? "Hide the numbers" : "Show as a table"}
      </button>
      {table && (
        <div className="mt-3 max-h-64 overflow-auto rounded-md border">
          <table className="w-full text-xs tabular-nums">
            <thead className="sticky top-0 bg-muted/60 text-left text-muted-foreground">
              <tr><th className="px-3 py-2 font-medium">{range === "30d" ? "Day" : "Week to"}</th><th className="px-3 py-2 font-medium">People</th><th className="px-3 py-2 font-medium">{legend.first}</th></tr>
            </thead>
            <tbody>
              {[...bars].reverse().map((b) => (
                <tr key={b.day} className="border-t"><td className="px-3 py-1.5">{fmtDay(b.day, { weekday: "short", day: "numeric", month: "short" })}</td><td className="px-3 py-1.5">{b.people}</td><td className="px-3 py-1.5">{b.first}</td></tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

export function Tooltip({ x, children }: { x: number; children: ReactNode }) {
  // Kept inside the chart: flips to the left of the bar past the middle.
  const right = x > 0.6;
  return (
    <div
      role="status"
      className="pointer-events-none absolute top-2 z-10 min-w-36 rounded-lg border bg-background/95 px-3 py-2 shadow-sm backdrop-blur"
      style={right ? { right: `${(1 - x) * 100 + 2}%` } : { left: `${x * 100 + 2}%` }}
    >
      {children}
    </div>
  );
}

export function TooltipRow({ color, value, label }: { color: string; value: number; label: string }) {
  return (
    <p className="flex items-center gap-2">
      <span className={cx("h-0.5 w-2.5 rounded-full", color)} />
      <span className="font-medium tabular-nums">{value}</span>
      <span className="text-muted-foreground">{label}</span>
    </p>
  );
}

/** 28 days, one square each: how long they had it open that day. */
export function Strip({ strip, className }: { strip: number[]; className?: string }) {
  const days = strip.filter((x) => x > 0).length;
  return (
    <span className={cx("items-center gap-[3px]", className)} role="img" aria-label={`Used on ${days} of the last 28 days`} title={`Used on ${days} of the last 28 days`}>
      {strip.map((x, k) => (
        <span
          key={k}
          className={cx("h-3.5 w-1.5 rounded-[2px]", x === 0 ? "bg-muted" : "bg-chart-returning", k % 7 === 6 && k < 27 && "mr-[3px]")}
          style={x ? { opacity: [0, 0.35, 0.65, 1][x] } : undefined}
        />
      ))}
    </span>
  );
}

/** What an empty part of the page will show, so it reads as "not yet", not "broken". */
export function EmptyNote({ title, children, className }: { title: string; children?: ReactNode; className?: string }) {
  return (
    <div className={cx("flex flex-col items-center justify-center rounded-lg border border-dashed px-6 py-8 text-center", className)}>
      <p className="text-sm font-medium">{title}</p>
      {children && <p className="mt-1 max-w-sm text-xs leading-5 text-pretty text-muted-foreground">{children}</p>}
    </div>
  );
}

export function Chip({ active, onClick, label, count, title }: { active: boolean; onClick: () => void; label: string; count: number; title?: string }) {
  return (
    <button
      type="button"
      role="tab"
      aria-selected={active}
      title={title}
      onClick={onClick}
      className={cx("flex h-7 items-center gap-1.5 rounded-sm border px-2.5 text-xs transition-colors", active ? "border-foreground/20 bg-foreground text-background" : "text-muted-foreground hover:bg-muted hover:text-foreground")}
    >
      {label} <span className={cx("tabular-nums", active ? "text-background/70" : "text-muted-foreground/70")}>{count}</span>
    </button>
  );
}

export function Segmented<T extends string>({ value, onChange, options }: { value: T; onChange: (v: T) => void; options: [T, string][] }) {
  return (
    <div className="flex rounded-lg bg-muted p-0.5 text-xs" role="tablist">
      {options.map(([v, label]) => (
        <button
          key={v}
          type="button"
          role="tab"
          aria-selected={value === v}
          onClick={() => onChange(v)}
          className={cx("rounded-md px-2.5 py-1 font-medium transition-colors", value === v ? "bg-background text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground")}
        >
          {label}
        </button>
      ))}
    </div>
  );
}

export function Meter({ share, className }: { share: number; className?: string }) {
  return (
    <span className={cx("block h-1.5 overflow-hidden rounded-full bg-chart-returning/15", className)} aria-hidden>
      <span className="block h-full rounded-full bg-chart-returning transition-[width] duration-700" style={{ width: `${Math.max(0, Math.min(1, share)) * 100}%` }} />
    </span>
  );
}

export function Avatar({ name, size = "sm", className }: { name: string; size?: "xs" | "sm"; className?: string }) {
  const initials = name.split(/[\s@._-]+/).filter(Boolean).slice(0, size === "xs" ? 1 : 2).map((w) => w[0]!.toUpperCase()).join("");
  return (
    <span aria-hidden className={cx("flex shrink-0 items-center justify-center rounded-full bg-muted font-semibold text-foreground", size === "xs" ? "size-6 text-[10px]" : "size-8 text-[11px]", className)}>
      {initials}
    </span>
  );
}

/** A number that eases to its new value when it changes, so live updates are noticed, not jarring. */
export function Num({ n }: { n: number }) {
  const [shown, setShown] = useState(n);
  const from = useRef(n);
  useEffect(() => {
    const start = from.current;
    if (start === n) return;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return void ((from.current = n), setShown(n));
    const t0 = performance.now();
    let raf = 0;
    const step = (t: number) => {
      const k = Math.min(1, (t - t0) / 600);
      const v = Math.round(start + (n - start) * (1 - Math.pow(1 - k, 3)));
      setShown(v);
      if (k < 1) raf = requestAnimationFrame(step);
      else from.current = n;
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [n]);
  return <>{shown.toLocaleString()}</>;
}

/** Re-renders every 30s so "2 minutes ago" stays true. */
export function useNow() {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(t);
  }, []);
  return now;
}

/** 0 and up to four round steps that reach past the top bar. */
export function niceTicks(max: number): number[] {
  const steps = [1, 2, 5, 10, 20, 25, 50, 100, 200, 250, 500, 1000, 2000, 2500, 5000];
  const step = steps.find((s) => max / s <= 4) ?? Math.ceil(max / 4);
  return Array.from({ length: Math.ceil(max / step) + 1 }, (_, k) => k * step);
}

export const shift = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
export const fmtDay = (day: string, o: Intl.DateTimeFormatOptions) => new Date(`${day}T00:00:00Z`).toLocaleDateString(undefined, { ...o, timeZone: "UTC" });
export const hours = (minutes: number) => (minutes < 600 ? `${Math.round(minutes / 6) / 10} hours` : `${Math.round(minutes / 60)} hours`);

export function ago(iso: string, now: number) {
  const s = Math.max(0, Math.round((now - new Date(iso).getTime()) / 1000));
  if (s < 60) return "just now";
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.round(h / 24);
  if (d === 1) return "yesterday";
  return d < 30 ? `${d} days ago` : new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "short" });
}
