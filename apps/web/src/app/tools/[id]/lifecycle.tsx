"use client";

import { useEffect, useState, type ReactNode } from "react";
import type { DeployRow, ToolView } from "@/lib/tool-page.ts";
import { ago } from "@/lib/ago.ts";
import { shareSummary } from "./share-panel.tsx";
import { buttonClass, cx } from "@/components/ui.tsx";

/** The newest version that's newer than what's live: the one waiting for someone to look at it. */
export function newerPreview(view: ToolView): DeployRow | null {
  const live = view.deploys.find((d) => d.live);
  const newest = view.deploys.find((d) => d.state === "ready");
  if (!newest || newest.live) return null;
  return !live || Date.parse(newest.createdAt) > Date.parse(live.createdAt) ? newest : null;
}

const MOVING: DeployRow["state"][] = ["uploading", "building", "deploying"];

const COLOR = { building: "#eab308", preview: "#f97316", review: "#8b5cf6", live: "#10b981", shared: "#2f5bff", refused: "#ef4444" } as const;

/** Where a station is: passed (lit), the one that wants someone now (lit, ringed), or still ahead. */
type State = "ahead" | "passed" | "here";

interface Station {
  key: string;
  label: string;
  color: string;
  state: State;
  pulse?: boolean;
  /** A short state, on the line under the name (Ready, Waiting for an admin). */
  status?: string | null;
  when?: string | null;
  detail?: ReactNode;
  actions?: ReactNode;
}

/**
 * A tool's line, like a tube map: Building, Preview, an admin's Review when publishing waits for
 * one, Live and Shared.
 */
export function Lifecycle(props: {
  view: ToolView;
  now: number;
  busy: string | null;
  onPreview: (deploy: string) => void;
  onPublish: (deploy: string) => void;
  /** The tool's share button (its owner's or an admin's), or null. */
  share: ReactNode;
}) {
  const { view, now } = props;
  const moving = view.deploys.find((d) => MOVING.includes(d.state));
  const waiting = newerPreview(view);
  const live = view.live ? view.deploys.find((d) => d.id === view.live!.deploy) : null;
  const shared = shareSummary(view.sharing);
  const withAnyone = shared !== "Only me";
  const review = view.review && view.review.kind !== "share" ? view.review : null;
  const pending = review?.status === "pending";
  // Publishing changes what people open: it asks once more, and forgets after a few seconds.
  const [asking, setAsking] = useState(false);
  useEffect(() => {
    if (!asking) return;
    const t = setTimeout(() => setAsking(false), 6000);
    return () => clearTimeout(t);
  }, [asking]);

  const stations: Station[] = [
    {
      key: "building",
      label: "Building",
      color: COLOR.building,
      // Lit only while a version is building: it's a moment, not somewhere the tool stays.
      state: moving ? "here" : "ahead",
      pulse: !!moving,
      status: moving ? (moving.state === "uploading" ? "Uploading" : moving.state === "deploying" ? "Starting" : "Building") : null,
      when: moving ? ago(moving.createdAt, now) : null,
      detail: moving ? (moving.message ?? "A new version is on its way.") : <span className="text-muted-foreground">Nothing building. New versions from Claude build here first.</span>,
    },
    {
      key: "preview",
      label: "Preview",
      color: COLOR.preview,
      // While a version builds, nothing has reached Preview yet: it's greyed out until it lands.
      state: moving ? "ahead" : waiting && !pending ? "here" : waiting || live ? "passed" : "ahead",
      status: moving ? null : waiting ? "Ready" : null,
      when: waiting ? ago(waiting.createdAt, now) : null,
      detail: moving ? (
        <span className="text-muted-foreground">The new version lands here when it&apos;s built.</span>
      ) : waiting ? (
        <>
          {waiting.message ?? "A new version, not live yet."}
          {waiting.fixes.length > 0 && (
            <span className="mt-1.5 flex flex-wrap items-center gap-1 text-xs text-muted-foreground">
              fixes
              {waiting.fixes.map((n) => (
                <a key={n} href={`/tools/${view.id}?view=feedback&issue=${n}`} className="rounded-sm bg-muted px-1 font-medium text-foreground hover:underline">
                  #{n}
                </a>
              ))}
            </span>
          )}
        </>
      ) : (
        <span className="text-muted-foreground">Nothing new. Ask Claude for a change; it lands here first.</span>
      ),
      actions:
        waiting &&
        !pending &&
        !moving &&
        (asking ? (
          <>
            <button type="button" onClick={() => (setAsking(false), props.onPublish(waiting.id))} className={buttonClass("primary", "sm")}>
              {view.reviewsApply ? "Yes, ask an admin" : live ? "Yes, make it live" : "Yes, publish"}
            </button>
            <button type="button" onClick={() => setAsking(false)} className={buttonClass("ghost", "sm")}>
              Cancel
            </button>
          </>
        ) : (
          <>
            <button type="button" onClick={() => props.onPreview(waiting.id)} className={buttonClass("outline", "sm")}>
              Preview
            </button>
            <button type="button" disabled={!!props.busy} onClick={() => setAsking(true)} className={buttonClass("primary", "sm")}>
              {props.busy === `publish:${waiting.id}` ? "Publishing…" : view.reviewsApply ? "Ask to publish" : live ? "Make live" : "Publish"}
            </button>
          </>
        )),
    },
    ...(view.reviewsApply || review
      ? [
          {
            key: "review",
            label: "Review",
            color: review?.status === "rejected" ? COLOR.refused : COLOR.review,
            // A new preview hasn't been reviewed yet; with none waiting, what's live got past here.
            state: (pending || review?.status === "rejected" ? "here" : live && !waiting && !moving ? "passed" : "ahead") as State,
            status: pending ? "Waiting" : review?.status === "rejected" ? "Turned down" : null,
            when: review ? ago(review.at, now) : null,
            detail: pending ? (
              "A Kuriko admin approves it before everyone gets it."
            ) : review?.status === "rejected" ? (
              review.note ? `“${review.note}”` : `By ${review.by.split("@")[0]}`
            ) : (
              <span className="text-muted-foreground">Publishing waits for a Kuriko admin here, because everyone gets it.</span>
            ),
          } satisfies Station,
        ]
      : []),
    {
      key: "live",
      label: "Live",
      color: COLOR.live,
      state: live ? "passed" : "ahead",
      when: view.live ? `${view.live.kind === "rollback" ? "Rolled back" : "Published"} ${ago(view.live.at, now)}` : null,
      detail: live ? (live.message ?? "What people open") : <span className="text-muted-foreground">Not published yet</span>,
      actions: live && (
        <button type="button" onClick={() => props.onPreview(live.id)} className={buttonClass("outline", "sm")}>
          Open
        </button>
      ),
    },
    {
      key: "shared",
      label: "Shared",
      color: COLOR.shared,
      state: live && withAnyone ? "passed" : "ahead",
      detail: withAnyone ? (
        <>
          With <span className="font-medium">{shared === "Everyone" ? "everyone" : shared}</span>
        </>
      ) : (
        <span className="text-muted-foreground">{view.canShare ? "Only you" : "Shared by its owner"}</span>
      ),
      actions: props.share,
    },
  ];


  return (
    <section aria-label="Where it stands" className="mt-6 rounded-lg border bg-card px-6 pt-[29px] pb-4">
      {/* Stations spread edge to edge, each the same width, so they sit evenly along the line. */}
      <ol className="relative flex w-full justify-between">
        {/* One unbroken line from the first station to the last: each stretch blends from one
            station's colour to the next where the tool has got that far, grey beyond. */}
        <span aria-hidden className="absolute inset-x-10 top-[8.5px] h-[3px] rounded-full" style={{ background: lineGradient(stations) }} />
        {/* A build on its way: the stretch from Building to Preview carries it, not yet lit. */}
        {moving && (
          <span
            aria-hidden
            className="absolute top-[8.5px] h-[3px] overflow-hidden rounded-full"
            style={{ left: "2.5rem", width: `calc((100% - 5rem) / ${stations.length - 1})`, background: `color-mix(in oklab, ${COLOR.building} 22%, transparent)` }}
          >
            <span
              className="kuriko-flow absolute inset-0"
              style={{ backgroundImage: `linear-gradient(90deg, transparent, ${COLOR.building}, ${COLOR.preview}, transparent)`, backgroundSize: "45% 100%", animationDuration: "1.4s" }}
            />
          </span>
        )}
        {/* Light running along the line where the tool has got to, so it feels alive. */}
        <span
          aria-hidden
          className="kuriko-flow absolute inset-x-10 top-[8.5px] h-[3px] rounded-full"
          style={{ maskImage: litMask(stations), WebkitMaskImage: litMask(stations) }}
        />
        {stations.map((s) => (
          <li key={s.key} className="relative flex w-20 shrink-0 justify-center">
            <StationDot station={s} />
          </li>
        ))}
      </ol>
    </section>
  );
}

/** The line's colours: each stretch fades from one station's colour to the next, where both are reached. */
function lineGradient(stations: Station[]) {
  const n = stations.length - 1;
  const stops: string[] = [];
  stations.slice(0, -1).forEach((a, i) => {
    const b = stations[i + 1]!;
    // A preview waiting for someone hasn't gone further yet: the line stops at it.
    const lit = a.state !== "ahead" && b.state !== "ahead" && !(a.key === "preview" && a.state === "here");
    const [from, to] = [(i / n) * 100, ((i + 1) / n) * 100];
    stops.push(`${lit ? a.color : "var(--border)"} ${from}%`, `${lit ? b.color : "var(--border)"} ${to}%`);
  });
  return `linear-gradient(to right, ${stops.join(", ")})`;
}

/** Where the line is lit, as a mask: the running light shows only there. */
function litMask(stations: Station[]) {
  const n = stations.length - 1;
  const stops: string[] = [];
  stations.slice(0, -1).forEach((a, i) => {
    const b = stations[i + 1]!;
    const lit = a.state !== "ahead" && b.state !== "ahead" && !(a.key === "preview" && a.state === "here");
    stops.push(`${lit ? "black" : "transparent"} ${(i / n) * 100}%`, `${lit ? "black" : "transparent"} ${((i + 1) / n) * 100}%`);
  });
  return `linear-gradient(to right, ${stops.join(", ")})`;
}

/** A station: its dot and name on the line, and its card on hover or focus (or a tap, on touch). */
function StationDot({ station: s }: { station: Station }) {
  const filled = s.state !== "ahead";
  const [pinned, setPinned] = useState(false);
  return (
    <div className="group relative flex flex-col items-center" onMouseLeave={() => setPinned(false)}>
      <button
        type="button"
        aria-expanded={pinned}
        aria-label={`${s.label}${s.status ? `: ${s.status}` : ""}`}
        onClick={() => setPinned((p) => !p)}
        className="flex flex-col items-center rounded-sm px-1 outline-none focus-visible:ring-3 focus-visible:ring-ring/40"
      >
        <span className="relative flex size-5 items-center justify-center">
          {/* The station that wants someone breathes; one that's building breathes faster. */}
          {s.state === "here" && (
            <span
              className={cx("absolute inset-0 rounded-full", s.pulse ? "animate-ping" : "kuriko-live")}
              style={{ color: `color-mix(in oklab, ${s.color} 45%, transparent)`, background: s.pulse ? `color-mix(in oklab, ${s.color} 30%, transparent)` : undefined }}
            />
          )}
          <span
            className="relative size-3 rounded-full border-[3px] transition-transform group-hover:scale-125"
            style={{
              borderColor: filled ? s.color : "color-mix(in oklab, var(--muted-foreground) 60%, var(--card))",
              background: filled && s.state !== "here" ? s.color : "var(--card)",
              boxShadow: filled ? `0 0 10px color-mix(in oklab, ${s.color} 55%, transparent)` : undefined,
            }}
          />
        </span>
        <span className={cx("mt-1.5 text-xs whitespace-nowrap", s.state === "here" ? "font-medium text-foreground" : s.state === "passed" ? "text-foreground" : "text-muted-foreground")}>{s.label}</span>
      </button>
      <Card station={s} open={pinned} onDismiss={() => setPinned(false)} />
    </div>
  );
}

/** The station's card: what's there, when, and what you can do. */
function Card({ station: s, open, onDismiss }: { station: Station; open: boolean; onDismiss: () => void }) {
  return (
    // pt-2 bridges the gap, so the pointer can move from the dot into the card without it closing.
    <div className={cx("absolute top-full left-1/2 z-30 w-72 -translate-x-1/2 pt-2", open ? "block" : "hidden group-focus-within:block group-hover:block")}>
      <div
        className="rounded-lg border bg-card p-3.5 text-left shadow-lg"
        onClickCapture={(e) => {
          // A button that opens something over the page (Share) closes the card behind it.
          if (!(e.target as HTMLElement).closest("[data-dismiss-card]")) return;
          onDismiss();
          setTimeout(() => (document.activeElement as HTMLElement | null)?.blur?.());
        }}
      >
        <div className="flex items-center gap-2 text-sm">
          <span aria-hidden className="size-2 rounded-full" style={{ background: s.color }} />
          <span className="font-medium">{s.label}</span>
          {s.status && (
            <span className="rounded-sm px-1.5 py-px text-[11px] font-medium" style={{ color: s.color, background: `color-mix(in oklab, ${s.color} 14%, transparent)` }}>
              {s.status}
            </span>
          )}
          {s.when && <span className="ml-auto truncate text-xs text-muted-foreground">{s.when}</span>}
        </div>
        {s.detail && <div className="mt-2 text-sm">{s.detail}</div>}
        {s.actions && <div className="mt-3 flex flex-wrap gap-1.5">{s.actions}</div>}
      </div>
    </div>
  );
}
