"use client";

import { useCallback, useEffect, useRef, useState, type ComponentType } from "react";
import type { DeployRow, ToolView } from "@/lib/tool-page.ts";
import { SharePanel } from "./share-panel.tsx";
import { Lifecycle, newerPreview } from "./lifecycle.tsx";
import { ago } from "@/lib/ago.ts";
import { ArrowUpCircle, Check, ExternalLink, Eye, MoreHorizontal, RotateCcw, ScrollText, X, buttonClass, cx } from "@/components/ui.tsx";

const MOVING: DeployRow["state"][] = ["uploading", "building", "deploying"];

const STATUS: Record<DeployRow["state"], { label: string; dot: string; text: string }> = {
  uploading: { label: "Uploading", dot: "bg-sky-500 animate-pulse", text: "text-sky-700 dark:text-sky-400" },
  building: { label: "Building", dot: "bg-amber-500 animate-pulse", text: "text-amber-700 dark:text-amber-400" },
  deploying: { label: "Starting", dot: "bg-amber-500 animate-pulse", text: "text-amber-700 dark:text-amber-400" },
  ready: { label: "Ready", dot: "bg-emerald-500", text: "text-emerald-700 dark:text-emerald-400" },
  failed: { label: "Failed", dot: "bg-red-500", text: "text-red-700 dark:text-red-400" },
};

const person = (email: string) => email.split("@")[0];

export function DeploysView({ initial, onChange, onPreview }: { initial: ToolView; onChange?: (v: ToolView) => void; onPreview: (deploy: string) => void }) {
  const [view, setViewState] = useState(initial);
  const setView = useCallback((v: ToolView) => (setViewState(v), onChange?.(v)), [onChange]);
  // The first render uses the server's clock, so its "3 minutes ago" matches what the server sent;
  // the browser's clock takes over straight after.
  const [now, setNow] = useState(() => Date.parse(initial.at));
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(() => initial.deploys.find((d) => MOVING.includes(d.state))?.id ?? null);

  const refresh = useCallback(async () => {
    const r = await fetch(`/tools/${initial.id}/state`, { cache: "no-store" });
    if (r.ok) setView(await r.json());
  }, [initial.id, setView]);

  // Follow deploys while they move; otherwise look now and then (Claude may deploy at any time).
  useEffect(() => {
    const t = setInterval(() => void refresh(), view.inFlight ? 2500 : 15000);
    return () => clearInterval(t);
  }, [refresh, view.inFlight]);
  useEffect(() => {
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(t);
  }, []);
  // A new deploy appearing opens its log, as it would on a deploy dashboard.
  const newest = view.deploys[0];
  const seen = useRef(newest?.id);
  useEffect(() => {
    if (newest && newest.id !== seen.current) {
      seen.current = newest.id;
      if (MOVING.includes(newest.state)) setOpen(newest.id);
    }
  }, [newest]);

  const waitingId = newerPreview(view)?.id ?? null;

  async function act(key: string, body: Record<string, string>) {
    setBusy(key);
    setError(null);
    try {
      const r = await fetch(`/tools/${view.id}/action`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      const out = (await r.json().catch(() => ({}))) as { error?: string };
      if (!r.ok) setError(out.error ?? "That didn't work. Try again.");
      // 202: it waits for an admin's review (the banner below shows it once the page refreshes).
      await refresh();
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="mt-10">
      {/* ---------------------------------------------------------------- the tool */}
      <div className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
        <div className="min-w-0">
          <h1 className="text-3xl font-semibold tracking-[-0.03em]">{view.name} versions</h1>
        </div>
        {view.live && (
          <Confirm
            label="Instant rollback"
            confirm={view.rollbackTo ? `Roll back to ${whenOf(view, view.rollbackTo, now)}?` : ""}
            disabled={!view.rollbackTo || !!busy}
            busy={busy === "rollback"}
            title={view.rollbackTo ? "Put the version that was live before this one back" : "Nothing earlier to roll back to"}
            onConfirm={() => act("rollback", { action: "rollback" })}
            small
          />
        )}
      </div>

      <Lifecycle
        view={view}
        now={now}
        busy={busy}
        onPreview={onPreview}
        onPublish={(d) => act(`publish:${d}`, { action: "publish", deploy: d })}
        share={view.canShare ? <SharePanel view={view} onChanged={refresh} size="sm" label="Share…" /> : null}
      />

      {/* A publish or rollback waiting shows on the line; sharing with everyone has no station, so it says so here. */}
      {view.review?.kind === "share" && <ReviewNote review={view.review} when={(d) => whenOf(view, d, now)} />}

      {error && (
        <p role="alert" className="mt-6 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-sm text-destructive">
          {error}
        </p>
      )}

      {/* ---------------------------------------------------------------- deployments */}
      <section className="mt-10">
        <div className="flex items-baseline justify-between">
          <h2 className="font-medium">Versions</h2>
          <p className="text-xs text-muted-foreground">
            {view.inFlight ? (
              <span className="inline-flex items-center gap-1.5">
                <span className="size-1.5 animate-pulse rounded-full bg-amber-500" />
                updating live
              </span>
            ) : (
              `${view.deploys.length} ${view.deploys.length === 1 ? "version" : "versions"}`
            )}
          </p>
        </div>
        {view.deploys.length === 0 ? (
          <p className="mt-4 rounded-xl border border-dashed p-8 text-center text-sm text-muted-foreground">
            No versions yet. Ask Claude to build {view.name}; each version shows up here as it builds.
          </p>
        ) : (
          <ul className="mt-3 divide-y overflow-visible rounded-lg border bg-card">
            {view.deploys.map((d) => (
              <DeployItem
                key={d.id}
                d={d}
                now={now}
                open={open === d.id}
                onToggle={() => setOpen(open === d.id ? null : d.id)}
                busy={busy}
                onPublish={() => act(`publish:${d.id}`, { action: "publish", deploy: d.id })}
                toolId={view.id}
                hasLive={!!view.live}
                waiting={d.id === waitingId}
                onPreview={() => onPreview(d.id)}
              />
            ))}
          </ul>
        )}
      </section>

    </div>
  );
}

/** How long a deploy took (upload to preview), or has been going. */
function took(d: DeployRow, now: number) {
  const end = MOVING.includes(d.state) ? now : new Date(d.updatedAt).getTime();
  const s = Math.max(0, Math.round((end - new Date(d.createdAt).getTime()) / 1000));
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${Math.round(s / 3600)}h`;
}

const ROLE_DOT = { Admin: "#ff2e88", Builder: "#2f5bff", Viewer: "#ff8a00" } as const;

function RoleTag({ role }: { role: keyof typeof ROLE_DOT }) {
  return (
    <span className="inline-flex shrink-0 items-center gap-1 rounded-sm border px-1 py-px text-[10px] font-medium text-muted-foreground">
      <span aria-hidden className="size-1.5 rounded-full" style={{ background: ROLE_DOT[role] }} />
      {role}
    </span>
  );
}

/** Who made a version: their picture (or initials), with their profile on hover. */
function Author({ d }: { d: DeployRow }) {
  const name = d.byName || person(d.by);
  const initials = name.split(/[\s._-]+/).map((w) => w[0]).filter(Boolean).slice(0, 2).join("").toUpperCase();
  const [broken, setBroken] = useState(false);
  const face = (size: string, text: string) =>
    d.byImage && !broken ? (
      // eslint-disable-next-line @next/next/no-img-element -- a small picture from the sign-in provider
      <img src={d.byImage} alt="" referrerPolicy="no-referrer" onError={() => setBroken(true)} className={cx(size, "shrink-0 rounded-full object-cover")} />
    ) : (
      <span aria-hidden className={cx(size, text, "flex shrink-0 items-center justify-center rounded-full bg-muted font-semibold text-muted-foreground")}>
        {initials || "?"}
      </span>
    );
  return (
    <span className="group/author relative flex" tabIndex={0} aria-label={`Made by ${name}`}>
      {face("size-7", "text-[10px]")}
      {/* The profile, on hover or focus. */}
      <span role="tooltip" className="absolute top-full left-0 z-30 hidden pt-2 group-hover/author:block group-focus/author:block">
        <span className="block w-72 rounded-lg border bg-card p-3.5 shadow-lg">
          <span className="flex items-center gap-3">
            {face("size-11", "text-xs")}
            <span className="min-w-0">
              <span className="flex items-center gap-1.5">
                <span className="truncate text-sm font-medium">{name}</span>
                {d.byProfile && <RoleTag role={d.byProfile.role} />}
              </span>
              <span className="block truncate text-xs text-muted-foreground">{d.by}</span>
            </span>
          </span>
          {d.byProfile && (
            <>
              {d.byProfile.teams.length > 0 && (
                <span className="mt-3 flex flex-wrap gap-1">
                  {d.byProfile.teams.map((t) => (
                    <span key={t} className="rounded-sm border bg-muted/50 px-1.5 py-0.5 text-[11px] font-medium">
                      {t}
                    </span>
                  ))}
                </span>
              )}
              <span className="mt-3 block border-t pt-2.5 text-xs text-muted-foreground">
                {d.byProfile.owner ? "Owns this tool" : "Builds this tool"} · made {d.byProfile.versions} {d.byProfile.versions === 1 ? "version" : "versions"}
              </span>
            </>
          )}
        </span>
      </span>
    </span>
  );
}

function DeployItem(props: {
  d: DeployRow;
  now: number;
  open: boolean;
  onToggle: () => void;
  busy: string | null;
  onPublish: () => void;
  toolId: string;
  hasLive: boolean;
  /** The newest version not yet live: the preview the line above points at. */
  waiting: boolean;
  onPreview: () => void;
}) {
  const { d, now, open } = props;
  const s = STATUS[d.state];
  const canPublish = d.state === "ready" && !d.live;
  const [asking, setAsking] = useState(false);
  useEffect(() => {
    if (!asking) return;
    const t = setTimeout(() => setAsking(false), 6000);
    return () => clearTimeout(t);
  }, [asking]);
  return (
    <li className={cx("group", open && "bg-muted/30")}>
      <div className="flex flex-wrap items-center gap-x-6 gap-y-2 px-4 py-3 text-sm md:grid md:grid-cols-[1.75rem_9rem_8rem_minmax(0,1fr)_auto] md:gap-x-4">
        <Author d={d} />
        {/* which deploy, and what it is now (like Vercel's environment line) */}
        <div className="min-w-0">
          <button type="button" onClick={props.onToggle} className="font-medium hover:underline" title={`${new Date(d.createdAt).toLocaleString()} · ${d.id} · show build log`} suppressHydrationWarning>
            {ago(d.createdAt, now)}
          </button>
          {d.state === "ready" && (
            <p className="mt-0.5 flex items-center gap-1.5 text-xs text-muted-foreground">
              {/* The same colours as the line above. */}
              {d.live ? (
                <span className="font-medium text-emerald-600 dark:text-emerald-400">Live</span>
              ) : d.wasLiveAt ? (
                "Was live"
              ) : (
                <span className={cx(props.waiting && "font-medium text-orange-600 dark:text-orange-400")}>{props.waiting ? "Preview" : "Older preview"}</span>
              )}
            </p>
          )}
        </div>
        {/* status */}
        <div className="flex items-center gap-2">
          <span className={cx("size-2 shrink-0 rounded-full", s.dot)} />
          <span className={cx("font-medium", d.state === "ready" ? "text-foreground" : s.text)}>{s.label}</span>
          <span className="text-xs text-muted-foreground tabular-nums">{took(d, now)}</span>
        </div>
        {/* what changed */}
        <div className="w-full min-w-0 md:w-auto">
          {d.message ? <p className="truncate">{d.message}</p> : !(d.state === "failed" && d.error) && !d.fixes.length && <p className="text-muted-foreground">—</p>}
          {d.fixes.length > 0 && (
            <p className="mt-0.5 flex flex-wrap items-center gap-1 text-xs text-muted-foreground">
              Fixes
              {d.fixes.map((n) => (
                <a key={n} href={`/tools/${props.toolId}?view=feedback&issue=${n}`} className="rounded-sm bg-muted px-1 font-medium text-foreground hover:underline">
                  #{n}
                </a>
              ))}
            </p>
          )}
          {d.state === "failed" && d.error && (
            <button type="button" onClick={props.onToggle} className="block max-w-full truncate text-left text-xs text-red-700 hover:underline dark:text-red-400" title={d.error}>
              {d.error}
            </button>
          )}
        </div>
        {/* actions, in a menu */}
        <div className="ml-auto flex items-center justify-end">
          {asking ? (
            <span className="inline-flex items-center gap-0.5 rounded-md bg-muted pl-2.5 text-xs font-medium whitespace-nowrap">
              {d.wasLiveAt ? "Roll back to this" : props.hasLive ? "Make live" : "Publish"}?
              <button type="button" onClick={() => (setAsking(false), props.onPublish())} aria-label="Yes" className={cx(ICON_BUTTON, "size-7 text-emerald-600 hover:text-emerald-700 dark:text-emerald-400")}>
                <Check />
              </button>
              <button type="button" onClick={() => setAsking(false)} aria-label="Cancel" className={cx(ICON_BUTTON, "size-7")}>
                <X />
              </button>
            </span>
          ) : props.busy === `publish:${d.id}` ? (
            <span className="px-2 text-xs text-muted-foreground">Working…</span>
          ) : (
            <span className="flex items-center gap-0.5">
            {d.previewHref ? (
              <button type="button" onClick={props.onPreview} aria-label={d.live ? "Open the live version" : "Preview this version"} title={d.live ? "Open" : "Preview"} className={ICON_BUTTON}>
                <Eye />
              </button>
            ) : (
              <span aria-hidden className="size-8" />
            )}
            <RowMenu
              label={`Actions for the version from ${ago(d.createdAt, now)}`}
              items={[
                canPublish && { label: d.wasLiveAt ? "Roll back to this" : "Publish", icon: d.wasLiveAt ? RotateCcw : ArrowUpCircle, onSelect: () => setAsking(true), disabled: !!props.busy },
                d.previewHref && { label: "Open in a new tab", icon: ExternalLink, href: d.previewHref },
                { label: open ? "Hide build log" : "Build log", icon: ScrollText, onSelect: props.onToggle },
              ]}
            />
            </span>
          )}
        </div>
      </div>
      {open && <BuildLog toolId={props.toolId} deploy={d.id} moving={MOVING.includes(d.state)} />}
    </li>
  );
}

const ICON_BUTTON = "relative inline-flex size-8 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:pointer-events-none disabled:opacity-40 [&_svg]:size-4";

type MenuItem = { label: string; icon: ComponentType<{ className?: string }>; onSelect?: () => void; href?: string; disabled?: boolean };

/** A row's actions behind a ⋯ button. Closes on a choice, a click elsewhere, or Escape. */
function RowMenu({ label, items }: { label: string; items: (MenuItem | false | null | undefined | "")[] }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => !box.current?.contains(e.target as Node) && setOpen(false);
    const esc = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", away);
    document.addEventListener("keydown", esc);
    return () => (document.removeEventListener("mousedown", away), document.removeEventListener("keydown", esc));
  }, [open]);
  const entries = items.filter((i): i is MenuItem => !!i);
  const row = "flex w-full items-center gap-2.5 rounded-md px-2.5 py-1.5 text-left text-sm transition-colors hover:bg-muted disabled:pointer-events-none disabled:opacity-50 [&_svg]:size-4 [&_svg]:text-muted-foreground";
  return (
    <div ref={box} className="relative">
      <button type="button" aria-label={label} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((o) => !o)} className={cx(ICON_BUTTON, open && "bg-muted text-foreground")}>
        <MoreHorizontal />
      </button>
      {open && (
        <div role="menu" className="absolute top-full right-0 z-30 mt-1 w-48 rounded-lg border bg-card p-1 text-card-foreground shadow-lg">
          {entries.map(({ label, icon: Icon, onSelect, href, disabled }) =>
            href ? (
              <a key={label} role="menuitem" href={href} target="_blank" rel="noopener" onClick={() => setOpen(false)} className={row}>
                <Icon />
                {label}
              </a>
            ) : (
              <button key={label} role="menuitem" type="button" disabled={disabled} onClick={() => (setOpen(false), onSelect?.())} className={row}>
                <Icon />
                {label}
              </button>
            ),
          )}
        </div>
      )}
    </div>
  );
}

/** The build log, followed while the build runs. */
function BuildLog({ toolId, deploy, moving }: { toolId: string; deploy: string; moving: boolean }) {
  const [log, setLog] = useState<string | null>(null);
  const box = useRef<HTMLPreElement>(null);
  const stick = useRef(true);

  useEffect(() => {
    let stop = false;
    const load = async () => {
      const r = await fetch(`/tools/${toolId}/log/${deploy}`, { cache: "no-store" });
      const body = (await r.json().catch(() => ({}))) as { log?: string; error?: string };
      if (!stop) setLog(r.ok ? (body.log ?? "") : `Couldn't load the log: ${body.error ?? r.status}`);
    };
    void load();
    const t = moving ? setInterval(load, 2000) : undefined;
    return () => {
      stop = true;
      if (t) clearInterval(t);
    };
  }, [toolId, deploy, moving]);

  useEffect(() => {
    if (box.current && stick.current) box.current.scrollTop = box.current.scrollHeight;
  }, [log]);

  return (
    <div className="px-4 pb-4">
      <pre
        ref={box}
        onScroll={(e) => {
          const el = e.currentTarget;
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
        }}
        className="max-h-96 overflow-auto rounded-lg bg-zinc-950 p-4 font-mono text-xs leading-relaxed whitespace-pre-wrap text-zinc-200"
      >
        {log === null ? "Loading…" : log || (moving ? "Waiting for the build to start…" : "No build log for this version.")}
        {moving && log ? <span className="animate-pulse text-zinc-500">{"\n"}▍</span> : null}
      </pre>
    </div>
  );
}

/** A button that asks once more before doing something people would notice. */
function Confirm(props: { label: string; confirm: string; onConfirm: () => void; disabled?: boolean; busy?: boolean; primary?: boolean; title?: string; small?: boolean }) {
  const [asking, setAsking] = useState(false);
  const size = props.small ? "sm" : "md";
  useEffect(() => {
    if (!asking) return;
    const t = setTimeout(() => setAsking(false), 5000);
    return () => clearTimeout(t);
  }, [asking]);
  if (props.busy) return <span className={buttonClass(props.primary ? "primary" : "outline", size, "opacity-60")}>Working…</span>;
  return asking ? (
    <span className="inline-flex items-center gap-1">
      <button type="button" onClick={() => (setAsking(false), props.onConfirm())} className={buttonClass("primary", size)}>
        {props.confirm}
      </button>
      <button type="button" onClick={() => setAsking(false)} className={buttonClass("ghost", size)}>
        Cancel
      </button>
    </span>
  ) : (
    <button type="button" onClick={() => setAsking(true)} disabled={props.disabled} title={props.title} className={buttonClass(props.primary ? "primary" : "outline", size)}>
      {props.label}
    </button>
  );
}


/** A change for everyone that waits for an admin (security review S7), or one an admin turned down. */
function ReviewNote({ review, when }: { review: NonNullable<ToolView["review"]>; when: (deploy: string) => string }) {
  const what = review.kind === "share" ? "Sharing it with everyone" : review.kind === "rollback" ? `Rolling back to the version from ${when(review.deploy ?? "")}` : `Publishing the version from ${when(review.deploy ?? "")}`;
  return review.status === "pending" ? (
    <p role="status" className="mt-6 rounded-lg border border-border bg-muted/50 px-3 py-2 text-sm">
      {what} waits for a Kuriko admin&apos;s review, since everyone in the company would see it. Nothing changes until they approve.
    </p>
  ) : (
    <p role="status" className="mt-6 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-sm">
      {what} was turned down by {review.by}
      {review.note ? <>: &ldquo;{review.note}&rdquo;</> : "."}
    </p>
  );
}

/** A deploy named the way people say it: when it was made. */
function whenOf(view: ToolView, deploy: string, now: number) {
  const d = view.deploys.find((x) => x.id === deploy);
  return d ? ago(d.createdAt, now) : deploy;
}
