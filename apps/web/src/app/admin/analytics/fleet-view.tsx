"use client";

import { useMemo, useState, type ReactNode } from "react";
import { Avatar, Chip, EmptyNote, Meter, Num, Segmented, Stat, Strip, UsageChart, fmtDay, hours } from "@/components/analytics-ui.tsx";
import { Lock, cx } from "@/components/ui.tsx";
import { IDLE_DAYS, TOOL_STATUS_HINT, TOOL_STATUS_LABEL, type FleetView as View, type OwnerRow, type ToolRow, type ToolStatus } from "@/lib/usage-across.ts";

// Admin → Analytics: every tool at once. The same pieces as a tool's own Analytics page, so the two
// read alike: a sentence first, four numbers, people over time, then the tools themselves.

const STATUS_ORDER: ToolStatus[] = ["growing", "steady", "new", "fading", "idle", "never"];
const STATUS_STYLE: Record<ToolStatus, string> = {
  growing: "bg-emerald-500/10 text-emerald-700 dark:text-emerald-400",
  steady: "bg-muted text-foreground/80",
  new: "bg-chart-first/12 text-orange-700 dark:text-orange-300",
  fading: "bg-amber-500/10 text-amber-700 dark:text-amber-400",
  idle: "bg-red-500/10 text-red-700 dark:text-red-400",
  never: "border border-dashed text-muted-foreground",
};
/** The same states as solid colours, for the bar that shows how the tools split. */
const STATUS_FILL: Record<ToolStatus, string> = {
  growing: "bg-emerald-500",
  steady: "bg-chart-returning",
  new: "bg-chart-first",
  fading: "bg-amber-500",
  idle: "bg-red-400",
  never: "bg-muted-foreground/25",
};
const d = (s: string) => ({ ["--d" as string]: s });

export function FleetView({ view }: { view: View }) {
  return (
    <div className="-mt-2">
      <div className="flex justify-end">
        <AsOf view={view} />
      </div>
      {view.empty ? <Empty view={view} /> : <Fleet view={view} />}
      <p className="mt-10 flex items-start gap-2 text-xs leading-5 text-muted-foreground">
        <Lock className="mt-0.5 size-3.5 shrink-0" />
        <span>Kuriko counts opens, time with a tool on screen, and changes made through it. Never what anyone sees or types. This page shows tools and their owners, and how many people: never who used what.</span>
      </p>
    </div>
  );
}

function Fleet({ view }: { view: View }) {
  return (
    <>
      <section className="kuriko-rise max-w-3xl">
        <h2 className="text-2xl font-semibold tracking-tight text-pretty md:text-3xl">{view.headline}</h2>
        {view.summary && <p className="mt-2 text-base leading-7 text-pretty text-muted-foreground">{view.summary}</p>}
      </section>
      <Stats view={view} />
      <UsageChart
        title="People using Kuriko"
        daily={view.daily}
        weekly={view.weekly}
        marks={view.launches}
        legend={{ returning: "Returning", first: "First time on Kuriko", mark: "New tool" }}
        nobody="Nobody used a tool"
      />
      {view.idle.length > 0 && <Idle idle={view.idle} />}
      <Tools view={view} />
      <div className="mt-6 grid gap-6 md:grid-cols-5">
        <Owners owners={view.owners} className="md:col-span-3" />
        <Split tools={view.tools} className="md:col-span-2" />
      </div>
    </>
  );
}

function Empty({ view }: { view: View }) {
  const points = [
    ["Which tools earn their place", "how many people each one reached, and who keeps coming back"],
    ["Who owns what", "every owner, their tools, and how far those tools reach"],
    ["What nobody opens", `tools unused for ${IDLE_DAYS} days, to ask their owners about`],
  ];
  return (
    <section className="kuriko-rise">
      <h2 className="text-2xl font-semibold tracking-tight text-pretty md:text-3xl">{view.headline}</h2>
      <p className="mt-2 max-w-2xl text-base leading-7 text-pretty text-muted-foreground">{view.summary}</p>
      <div className="relative mt-10 overflow-hidden rounded-xl border border-dashed p-6 sm:p-8">
        <div aria-hidden className="kuriko-dots absolute inset-0 [mask-image:radial-gradient(ellipse_at_top_right,black,transparent_70%)]" />
        <p className="relative text-sm font-medium">What you&apos;ll see here</p>
        <ul className="relative mt-4 grid gap-4 sm:grid-cols-3">
          {points.map(([title, body], k) => (
            <li key={title} className="kuriko-rise" style={d(`${0.1 + k * 0.08}s`)}>
              <p className="text-sm font-medium">{title}</p>
              <p className="mt-1 text-sm leading-6 text-muted-foreground">{body}</p>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}

/** When this was read, and who's in a tool right now. Admin pages load fresh rather than poll. */
function AsOf({ view }: { view: View }) {
  const time = new Date(view.at).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  return (
    <span className="flex items-center gap-2 text-xs text-muted-foreground" title="Reload the page for the latest">
      <span className={cx("relative size-2 rounded-full", view.hereNow ? "kuriko-live bg-emerald-500 text-emerald-500" : "bg-emerald-500/60")} aria-hidden />
      {view.hereNow > 0 ? `${view.hereNow} in a tool now · ` : ""}As of {time}
    </span>
  );
}

// ---------------------------------------------------------------- the four numbers

function Stats({ view }: { view: View }) {
  const s = view.stats;
  const delta = s.week - s.lastWeek;
  const toolsDelta = s.toolsWeek - s.toolsLastWeek;
  const reach = s.everyone ? s.reached / s.everyone : 0;
  return (
    <section className="kuriko-rise mt-8 grid grid-cols-2 overflow-hidden rounded-xl border md:grid-cols-4" style={d("0.05s")}>
      <Stat label="People this week" value={<Num n={s.week} />} cell={0}>
        {s.lastWeek === 0 && s.week === 0 ? (
          "Nobody last week either"
        ) : (
          <>
            <Change n={delta} /> {delta === 0 ? "as last week" : "vs last week"}
            {s.weekMinutes >= 60 ? ` · ${hours(s.weekMinutes)}` : ""}
          </>
        )}
      </Stat>
      <Stat label="Tools in use" value={<><Num n={s.toolsWeek} /><span className="ml-1 text-base font-normal text-muted-foreground">of {s.tools}</span></>} cell={1}>
        <span className="flex items-center gap-2">
          <Meter share={s.tools ? s.toolsWeek / s.tools : 0} className="w-14" />
          {toolsDelta === 0 ? "this week" : <><Change n={toolsDelta} /> vs last week</>}
        </span>
      </Stat>
      <Stat label="Reach" value={<><Num n={Math.round(reach * 100)} />%</>} cell={2}>
        <span className="flex items-center gap-2">
          <Meter share={reach} className="w-14" />
          {s.reached} of {s.everyone} in 4 weeks
        </span>
      </Stat>
      <Stat label="Idle" value={s.idle ? <Num n={s.idle} /> : <span className="text-muted-foreground/60">0</span>} cell={3}>
        {s.idle ? `${s.idle === 1 ? "tool" : "tools"} unopened for ${IDLE_DAYS} days` : "Every tool's in use"}
      </Stat>
    </section>
  );
}

function Change({ n }: { n: number }) {
  return (
    <span className={cx("font-medium", n > 0 ? "text-emerald-600 dark:text-emerald-400" : n < 0 ? "text-amber-600 dark:text-amber-400" : "")}>
      {n > 0 ? `↑ ${n}` : n < 0 ? `↓ ${-n}` : "Same"}
    </span>
  );
}

// ---------------------------------------------------------------- what nobody opens

function Idle({ idle }: { idle: View["idle"] }) {
  const names = idle.slice(0, 3).map((t) => t.name);
  const more = idle.length - names.length;
  return (
    <div className="kuriko-rise mt-6 flex items-start gap-3 rounded-lg bg-amber-500/8 px-4 py-3 text-sm" style={d("0.12s")}>
      <span className="mt-1.5 size-2 shrink-0 rounded-full bg-amber-500" aria-hidden />
      <p className="leading-6 text-pretty">
        <span className="font-medium">{list(names)}{more > 0 ? ` and ${more} more` : ""}</span>{" "}
        <span className="text-muted-foreground">
          {idle.length === 1 ? "hasn't" : "haven't"} been opened in {IDLE_DAYS} days. Ask {idle.length === 1 ? "its owner" : "their owners"} whether {idle.length === 1 ? "it's" : "they're"} still needed, or archive {idle.length === 1 ? "it" : "them"} in{" "}
          <a href="/admin/tools" className="font-medium text-foreground underline-offset-4 hover:underline">Tools</a>.
        </span>
      </p>
    </div>
  );
}

// ---------------------------------------------------------------- the tools

type Sort = "used" | "recent" | "name";
const PAGE = 10;

function Tools({ view }: { view: View }) {
  const [filter, setFilter] = useState<ToolStatus | "all">("all");
  const [sort, setSort] = useState<Sort>("used");
  const [all, setAll] = useState(false);
  const counts = useMemo(() => Object.fromEntries(STATUS_ORDER.map((s) => [s, view.tools.filter((t) => t.status === s).length])) as Record<ToolStatus, number>, [view.tools]);
  const shown = useMemo(() => {
    const picked = filter === "all" ? view.tools : view.tools.filter((t) => t.status === filter);
    if (sort === "used") return picked; // already most used first
    return [...picked].sort(sort === "name" ? (a, b) => a.name.localeCompare(b.name) : (a, b) => (b.lastUsed ?? "").localeCompare(a.lastUsed ?? "") || a.name.localeCompare(b.name));
  }, [view.tools, filter, sort]);
  const visible = all ? shown : shown.slice(0, PAGE);
  const today = view.at.slice(0, 10);

  return (
    <section className="kuriko-rise mt-6 overflow-hidden rounded-xl border" style={d("0.15s")}>
      <div className="flex flex-wrap items-end justify-between gap-3 p-4 sm:px-6 sm:pt-6">
        <div>
          <h2 className="text-sm font-medium">Tools</h2>
          <p className="mt-1 text-xs text-muted-foreground">Every tool that isn&apos;t archived, over the last 4 weeks</p>
        </div>
        <Segmented value={sort} onChange={(s) => (setSort(s), setAll(false))} options={[["used", "Most used"], ["recent", "Recent"], ["name", "A–Z"]]} />
      </div>
      <div className="flex flex-wrap gap-1.5 px-4 pb-4 sm:px-6" role="tablist" aria-label="Show">
        <Chip active={filter === "all"} onClick={() => (setFilter("all"), setAll(false))} label="All" count={view.tools.length} />
        {STATUS_ORDER.filter((s) => counts[s] > 0).map((s) => (
          <Chip key={s} active={filter === s} onClick={() => (setFilter(s), setAll(false))} label={TOOL_STATUS_LABEL[s]} count={counts[s]} title={TOOL_STATUS_HINT[s]} />
        ))}
      </div>

      <div className="hidden border-y bg-muted/30 px-6 py-2 text-[11px] font-medium text-muted-foreground sm:grid sm:grid-cols-[minmax(0,1fr)_6.5rem_13rem_6rem_6.5rem] sm:gap-4">
        <span>Tool</span><span>Status</span><span>Last 4 weeks</span><span className="text-right">People</span><span className="text-right">Last used</span>
      </div>
      <ul className="divide-y sm:divide-y-0">
        {visible.map((t) => (
          <ToolItem key={t.id} t={t} today={today} />
        ))}
      </ul>
      {shown.length > PAGE && (
        <div className="border-t px-6 py-3">
          <button type="button" onClick={() => setAll((a) => !a)} className="text-xs font-medium text-muted-foreground hover:text-foreground">
            {all ? "Show fewer" : `Show all ${shown.length}`}
          </button>
        </div>
      )}
    </section>
  );
}

function ToolItem({ t, today }: { t: ToolRow; today: string }) {
  // The strip's shades are against the tool's own busiest day, so a small tool's pattern still shows.
  const top = Math.max(1, ...t.strip);
  const levels = t.strip.map((n) => (n === 0 ? 0 : Math.max(1, Math.ceil((n / top) * 3))));
  return (
    <li className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-2 px-4 py-3 transition-colors hover:bg-muted/30 sm:grid-cols-[minmax(0,1fr)_6.5rem_13rem_6rem_6.5rem] sm:px-6">
      <div className="flex min-w-0 items-center gap-3">
        <ToolMark name={t.name} />
        <div className="min-w-0">
          <a href={`/tools/${t.id}?view=analytics`} className="block truncate text-sm font-medium underline-offset-4 hover:underline">
            {t.name}
          </a>
          <p className="truncate text-xs text-muted-foreground">
            {[t.ownerName, !t.published && "not published", t.actions > 0 && `${t.actions} ${t.actions === 1 ? "change" : "changes"}`].filter(Boolean).join(" · ")}
          </p>
        </div>
      </div>
      <span className="justify-self-end sm:justify-self-start">
        <span title={TOOL_STATUS_HINT[t.status]} className={cx("inline-flex rounded-sm px-2 py-0.5 text-[11px] font-medium whitespace-nowrap", STATUS_STYLE[t.status])}>{TOOL_STATUS_LABEL[t.status]}</span>
      </span>
      <Strip strip={levels} className="hidden sm:flex" />
      <span className="hidden text-right text-sm tabular-nums sm:block">
        {t.people ? (
          <>
            <span className="font-medium">{t.people}</span>
            {t.regulars > 0 && <span className="block text-[11px] text-muted-foreground">{t.regulars} {t.regulars === 1 ? "regular" : "regulars"}</span>}
          </>
        ) : (
          <span className="text-muted-foreground/60">–</span>
        )}
      </span>
      <span className="hidden text-right text-xs text-muted-foreground sm:block">{t.lastUsed ? sinceDay(t.lastUsed, today) : "Never"}</span>
    </li>
  );
}

/** A tool's initial in a rounded square: tools are squares, people are circles. */
function ToolMark({ name }: { name: string }) {
  return (
    <span aria-hidden className="flex size-8 shrink-0 items-center justify-center rounded-lg border bg-muted/50 text-[11px] font-semibold text-foreground">
      {name.trim()[0]?.toUpperCase() ?? "?"}
    </span>
  );
}

// ---------------------------------------------------------------- owners, and how the tools split

function Owners({ owners, className }: { owners: OwnerRow[]; className?: string }) {
  const [all, setAll] = useState(false);
  const most = Math.max(1, ...owners.map((o) => o.people));
  const shown = all ? owners : owners.slice(0, 6);
  return (
    <section className={cx("kuriko-rise rounded-xl border p-4 sm:p-6", className)} style={d("0.2s")}>
      <h2 className="text-sm font-medium">Owners</h2>
      <p className="mt-1 text-xs text-muted-foreground">Who owns what, and how many people their tools reached in 4 weeks</p>
      <ul className="mt-5 space-y-4">
        {shown.map((o) => (
          <li key={o.email} className="flex items-center gap-3">
            <Avatar name={o.name} />
            <div className="min-w-0 flex-1">
              <div className="flex items-baseline justify-between gap-3 text-sm">
                <span className="truncate font-medium" title={o.email}>{o.name}</span>
                <span className="shrink-0 text-xs text-muted-foreground tabular-nums">{o.people ? `${o.people} ${o.people === 1 ? "person" : "people"}` : "Nobody yet"}</span>
              </div>
              <Meter share={o.people / most} className="mt-1.5" />
              <p className="mt-1.5 truncate text-xs text-muted-foreground">
                {o.tools} {o.tools === 1 ? "tool" : "tools"}
                {o.tools > 1 ? ` · ${o.used} in use` : o.used ? "" : " · not used lately"}
              </p>
            </div>
          </li>
        ))}
      </ul>
      {owners.length > 6 && (
        <button type="button" onClick={() => setAll((a) => !a)} className="mt-4 text-xs font-medium text-muted-foreground hover:text-foreground">
          {all ? "Show fewer" : `Show all ${owners.length}`}
        </button>
      )}
    </section>
  );
}

function Split({ tools, className }: { tools: ToolRow[]; className?: string }) {
  const counts = STATUS_ORDER.map((s) => [s, tools.filter((t) => t.status === s).length] as const).filter(([, n]) => n > 0);
  return (
    <section className={cx("kuriko-rise flex flex-col rounded-xl border p-4 sm:p-6", className)} style={d("0.22s")}>
      <h2 className="text-sm font-medium">Where the tools are</h2>
      <p className="mt-1 text-xs text-muted-foreground">Every tool, by how it&apos;s used lately</p>
      {tools.length === 0 ? (
        <EmptyNote className="mt-4 flex-1" title="No tools yet" />
      ) : (
        <>
          <div className="mt-5 flex h-3 gap-[3px] overflow-hidden rounded-full" role="img" aria-label={counts.map(([s, n]) => `${n} ${TOOL_STATUS_LABEL[s].toLowerCase()}`).join(", ")}>
            {counts.map(([s, n]) => (
              <span key={s} className={cx("h-full transition-[flex-grow] duration-700 first:rounded-l-full last:rounded-r-full", STATUS_FILL[s])} style={{ flexGrow: n }} />
            ))}
          </div>
          <ul className="mt-5 space-y-2.5">
            {counts.map(([s, n]) => (
              <Legend key={s} color={STATUS_FILL[s]} label={TOOL_STATUS_LABEL[s]} hint={TOOL_STATUS_HINT[s]}>
                {n}
              </Legend>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}

function Legend({ color, label, hint, children }: { color: string; label: string; hint: string; children: ReactNode }) {
  return (
    <li className="flex items-baseline gap-2.5 text-sm">
      <span className={cx("size-2 shrink-0 translate-y-[-1px] rounded-[2px]", color)} aria-hidden />
      <span className="font-medium">{label}</span>
      <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">{hint}</span>
      <span className="shrink-0 tabular-nums">{children}</span>
    </li>
  );
}

// ---------------------------------------------------------------- small pieces

const list = (names: string[]) => (names.length <= 1 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`);

/** A day as people say it: today, yesterday, 5 days ago, or the date. */
function sinceDay(day: string, today: string) {
  const n = Math.round((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${day}T00:00:00Z`)) / 86_400_000);
  if (n <= 0) return "Today";
  if (n === 1) return "Yesterday";
  return n < 30 ? `${n} days ago` : fmtDay(day, { day: "numeric", month: "short", ...(n > 300 ? { year: "numeric" } : {}) });
}
