"use client";

import { useMemo, useState } from "react";
import { KURIKO_COLORS } from "./brand.tsx";
import { Lock, Search, Users, cx } from "./ui.tsx";
import { ago } from "@/lib/ago.ts";

/** One tool on the home page, as the list needs it (worked out on the server). */
export interface ToolItem {
  id: string;
  name: string;
  /** Its first sentence: the list says what a tool is, not everything it does. */
  summary: string;
  owner: { email: string; name: string; image: string | null; you: boolean };
  access: "private" | "shared" | "everyone";
  /** An admin sees it only because they're an admin: sharing alone wouldn't show it to them. */
  adminOnly: boolean;
  published: boolean;
  /** Opens in Kuriko; null if there's nothing this person can open yet. */
  href: string | null;
  /** People who used it in the last 30 days; null when this install's analytics are off. */
  people: number | null;
  /** When this person last had it open (ISO), if ever. */
  mine: string | null;
  createdAt: string;
}

type Sort = "used" | "recent" | "name";
type Show = "all" | "mine" | "shared";

const SORTS: { id: Sort; label: string }[] = [
  { id: "used", label: "Most used" },
  { id: "recent", label: "Recently opened" },
  { id: "name", label: "A–Z" },
];

/** Every tool you can open, in one list: search it, sort it, and see whose each one is. */
export function ToolList({ tools, now }: { tools: ToolItem[]; now: number }) {
  const [q, setQ] = useState("");
  const [sort, setSort] = useState<Sort>("used");
  const [show, setShow] = useState<Show>("all");
  const mineCount = tools.filter((t) => t.owner.you).length;
  const shown = useMemo(() => {
    const words = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const hit = (t: ToolItem) => {
      const text = `${t.name} ${t.summary} ${t.owner.name} ${t.owner.email}`.toLowerCase();
      return words.every((w) => text.includes(w));
    };
    const mine = (t: ToolItem) => (t.mine ? Date.parse(t.mine) : 0);
    const order: Record<Sort, (a: ToolItem, b: ToolItem) => number> = {
      // Most people lately, then the ones you open yourself, then newest.
      used: (a, b) => (b.people ?? 0) - (a.people ?? 0) || mine(b) - mine(a) || Date.parse(b.createdAt) - Date.parse(a.createdAt),
      recent: (a, b) => mine(b) - mine(a) || Date.parse(b.createdAt) - Date.parse(a.createdAt),
      name: (a, b) => a.name.localeCompare(b.name),
    };
    return tools
      .filter((t) => (show === "mine" ? t.owner.you : show === "shared" ? !t.owner.you : true))
      .filter(hit)
      .sort(order[sort]);
  }, [tools, q, sort, show]);

  return (
    <div className="mt-4">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
        <label className="relative flex-1">
          <span className="sr-only">Search tools</span>
          <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
          <input
            type="search"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="Search by name, what it does or who owns it"
            className="h-9 w-full rounded-md border bg-background pr-3 pl-9 text-sm outline-none placeholder:text-muted-foreground focus-visible:ring-3 focus-visible:ring-ring/40"
          />
        </label>
        <div className="flex items-center gap-2">
          {mineCount > 0 && mineCount < tools.length && (
            <Segmented
              label="Whose"
              value={show}
              onChange={setShow}
              options={[
                { id: "all", label: "All" },
                { id: "mine", label: "Yours" },
                { id: "shared", label: "Shared" },
              ]}
            />
          )}
          <label className="relative">
            <span className="sr-only">Sort</span>
            <select
              value={sort}
              onChange={(e) => setSort(e.target.value as Sort)}
              className="h-9 appearance-none rounded-md border bg-background pr-8 pl-3 text-sm outline-none focus-visible:ring-3 focus-visible:ring-ring/40"
            >
              {SORTS.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.label}
                </option>
              ))}
            </select>
            <svg aria-hidden viewBox="0 0 16 16" className="pointer-events-none absolute top-1/2 right-2.5 size-3.5 -translate-y-1/2 text-muted-foreground">
              <path d="m4 6 4 4 4-4" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </label>
        </div>
      </div>

      {shown.length ? (
        <ul className="mt-3 overflow-hidden rounded-lg border bg-card" data-testid="tool-list">
          {shown.map((t, i) => (
            <Row key={t.id} tool={t} index={tools.indexOf(t)} first={i === 0} now={now} />
          ))}
        </ul>
      ) : (
        <p className="mt-3 rounded-lg border border-dashed px-6 py-8 text-center text-sm text-muted-foreground">
          No tools match &ldquo;{q}&rdquo;.{" "}
          <button type="button" onClick={() => setQ("")} className="font-medium text-foreground underline-offset-4 hover:underline">
            Clear the search
          </button>
        </p>
      )}
    </div>
  );
}

function Segmented<T extends string>({ label, value, onChange, options }: { label: string; value: T; onChange: (v: T) => void; options: { id: T; label: string }[] }) {
  return (
    <div role="radiogroup" aria-label={label} className="flex h-9 items-center rounded-md border bg-background p-0.5">
      {options.map((o) => (
        <button
          key={o.id}
          type="button"
          role="radio"
          aria-checked={value === o.id}
          onClick={() => onChange(o.id)}
          className={cx("h-full rounded-[4px] px-2.5 text-sm transition-colors", value === o.id ? "bg-muted font-medium text-foreground" : "text-muted-foreground hover:text-foreground")}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

const SHAPES = ["circle", "square", "triangle"] as const;

function Row({ tool: t, index, first, now }: { tool: ToolItem; index: number; first: boolean; now: number }) {
  const shape = SHAPES[index % 3]!;
  return (
    <li className={cx("group relative grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-3.5 gap-y-2 px-4 py-3 transition-colors hover:bg-muted/40 sm:grid-cols-[auto_minmax(0,1fr)_10rem_10.5rem]", !first && "border-t")}>
      {/* The row is the link. Tools open through Kuriko, signed in. */}
      {t.href && <a href={t.href} className="absolute inset-0 z-10" aria-label={`Open ${t.name}`} />}
      <span aria-hidden className="flex size-9 items-center justify-center rounded-md bg-muted">
        <svg viewBox="0 0 20 20" className="size-4">
          {shape === "circle" && <circle cx="10" cy="10" r="7" fill={KURIKO_COLORS.circle} />}
          {shape === "square" && <rect x="3.5" y="3.5" width="13" height="13" rx="1.5" fill={KURIKO_COLORS.square} />}
          {shape === "triangle" && <path d="M10 3 L17.5 16.5 L2.5 16.5 Z" fill={KURIKO_COLORS.triangle} />}
        </svg>
      </span>

      <div className="min-w-0">
        <p className="flex min-w-0 items-center gap-2">
          <span className="truncate font-medium">{t.name}</span>
          <Access tool={t} />
          {!t.published && <span className="shrink-0 rounded-sm border border-dashed px-1.5 py-px text-[11px] text-muted-foreground">Not published</span>}
        </p>
        {t.summary && <p className="mt-0.5 truncate text-sm text-muted-foreground">{t.summary}</p>}
      </div>

      {/* whose */}
      <div className="col-start-2 flex min-w-0 items-center gap-2 text-sm sm:col-start-auto">
        <Face owner={t.owner} />
        <span className={cx("truncate", t.owner.you ? "text-foreground" : "text-muted-foreground")} title={t.owner.email}>
          {t.owner.you ? "You" : t.owner.name}
        </span>
      </div>

      {/* how much it's used */}
      <div className="col-start-2 text-xs text-muted-foreground tabular-nums sm:col-start-auto sm:text-right">
        {t.people !== null && t.people > 0 ? (
          <p className="flex items-center gap-1 sm:justify-end" title="People who used it in the last 30 days">
            <Users className="size-3.5" />
            {t.people} {t.people === 1 ? "person" : "people"}
          </p>
        ) : t.people === 0 ? (
          <p>Not used lately</p>
        ) : null}
        {t.mine && <p className="mt-0.5 whitespace-nowrap">Opened {ago(t.mine, now)}</p>}
      </div>
    </li>
  );
}

function Access({ tool: t }: { tool: ToolItem }) {
  const base = "inline-flex shrink-0 items-center gap-1 rounded-sm px-1.5 py-px text-[11px] font-medium";
  if (t.adminOnly) return <span className={cx(base, "bg-muted text-muted-foreground")} title="You see it because you're an admin">Admin view</span>;
  if (t.access === "everyone") return <span className={cx(base, "bg-emerald-500/10 text-emerald-700 dark:text-emerald-400")}>Everyone</span>;
  if (t.access === "shared") return <span className={cx(base, "bg-sky-500/10 text-sky-700 dark:text-sky-400")}>Shared</span>;
  return (
    <span className={cx(base, "text-muted-foreground")}>
      <Lock className="size-3" />
      Private
    </span>
  );
}

function Face({ owner }: { owner: ToolItem["owner"] }) {
  const initials = (owner.name || owner.email).split(/[\s._@-]+/).map((w) => w[0]).filter(Boolean).slice(0, 2).join("").toUpperCase();
  return owner.image ? (
    // eslint-disable-next-line @next/next/no-img-element -- a small avatar from the sign-in provider
    <img src={owner.image} alt="" referrerPolicy="no-referrer" className="size-6 shrink-0 rounded-full object-cover" />
  ) : (
    <span aria-hidden className="flex size-6 shrink-0 items-center justify-center rounded-full bg-muted text-[10px] font-semibold text-muted-foreground">
      {initials || "?"}
    </span>
  );
}
