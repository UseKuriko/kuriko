"use client";

import { useEffect, useState, type ComponentType } from "react";
import Link from "next/link";
import type { ToolBasics, ToolView } from "@/lib/tool-page.ts";
import { AppSquare, ArrowLeft, BarChart, ExternalLink, MessageSquare, PanelLeft, Rocket, Settings, buttonClass, cx } from "@/components/ui.tsx";
import type { IssueKind } from "@kuriko/access";
import { DeploysView } from "./deploys-view.tsx";
import { IssuesView, type IssueAt } from "./issues-view.tsx";
import { AnalyticsView } from "./analytics-view.tsx";
import { GeneralView } from "./general-view.tsx";
import { newerPreview } from "./lifecycle.tsx";
import type { UsageView } from "@/lib/usage.ts";

export type View = "app" | "general" | "versions" | "feedback" | "analytics";

const isIssues = (v: View) => v === "feedback";

const ITEMS: { id: View; label: string; icon: ComponentType<{ className?: string }>; manage?: boolean; own?: boolean; analytics?: boolean }[] = [
  { id: "app", label: "App", icon: AppSquare },
  { id: "general", label: "General", icon: Settings, own: true },
  { id: "versions", label: "Versions", icon: Rocket, manage: true },
  { id: "feedback", label: "Feedback", icon: MessageSquare },
  { id: "analytics", label: "Analytics", icon: BarChart, analytics: true },
];

/** What a tool may do in Kuriko's frame. No allow-top-navigation*: a tool can't navigate this tab. */
export const TOOL_FRAME_SANDBOX = "allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox allow-downloads allow-modals";
/** Where the tool itself opens, signed in, through Kuriko: the live version or one preview. */
const frameSrc = (id: string, preview: string | null) => `/open/${id}?to=${encodeURIComponent(`/t/${id}/?kuriko-preview=${preview ?? "off"}`)}`;

/**
 * A tool inside Kuriko: a quiet sidebar, and the tool itself as the main view. The tool runs on the
 * gateway's origin, never this one, so it's a frame here; its sign-in cookie is partitioned to
 * Kuriko's page.
 */
export function ToolShell(props: {
  basics: ToolBasics;
  deploys: ToolView | null;
  view: View;
  preview: string | null;
  viewer: string;
  viewerName: string;
  issue: IssueAt;
  /** Unread issues, for owners and admins. */
  unread: Record<IssueKind, number> | null;
  /** Whether this install has Analytics pages (policy.yaml's analytics isn't off). */
  analytics: boolean;
  /** The Analytics page's data, when it's the page being opened. */
  usage: UsageView | null;
}) {
  const { basics } = props;
  const [view, setViewState] = useState<View>(props.view);
  const [at, setAt] = useState<IssueAt>(props.issue);
  const [unread, setUnread] = useState(props.unread);
  // Switching views starts each one at its top (the list, for issues).
  const setView = (v: View) => (setViewState(v), setAt(null));
  const [preview, setPreview] = useState<string | null>(props.preview);
  const [collapsed, setCollapsed] = useState(false);
  const [deploys, setDeploys] = useState(props.deploys);

  // The address follows what's shown, so it can be shared or reloaded.
  useEffect(() => {
    const q = new URLSearchParams();
    if (view !== "app") q.set("view", view);
    if (view === "app" && preview) q.set("preview", preview);
    if (isIssues(view) && at !== null) q.set("issue", String(at));
    window.history.replaceState(null, "", `/tools/${basics.id}${q.size ? `?${q}` : ""}`);
  }, [view, preview, at, basics.id]);

  const live = deploys?.live?.deploy ?? null;
  const health = deploys?.deploys.find((d) => d.state === "building" || d.state === "uploading" || d.state === "deploying")
    ? "bg-amber-500 ring-amber-500/20"
    : deploys?.deploys[0]?.state === "failed"
      ? "bg-red-500 ring-red-500/20"
      : "bg-emerald-500 ring-emerald-500/20";

  const items = ITEMS.filter((i) => (!i.manage || basics.manage) && (!i.own || !!deploys?.canShare) && (!i.analytics || props.analytics));
  // A preview newer than what's live, for whoever can publish it.
  const waiting = deploys ? newerPreview(deploys) : null;

  return (
    <div className="flex min-h-screen">
      {/* ---------------------------------------------------------------- sidebar */}
      <aside className={cx("sticky top-0 hidden h-screen shrink-0 flex-col gap-0.5 border-r p-3 pt-6 transition-[width] duration-200 md:flex", collapsed ? "w-16" : "w-56")}>
        <Link href="/" title="All tools" className="mb-4 flex h-9 items-center gap-2.5 rounded-md px-2.5 text-sm text-muted-foreground transition-colors hover:text-foreground">
          <ArrowLeft className="size-4 shrink-0" />
          {!collapsed && <span>All tools</span>}
        </Link>
        {!collapsed && <p className="mb-2 truncate px-2.5 text-sm font-semibold">{basics.name}</p>}
        {items.map(({ id, label, icon: Icon }) => {
          const active = view === id;
          const count = id === "feedback" && unread ? unread.feature + unread.bug : undefined;
          return (
            <button
              key={id}
              type="button"
              title={label}
              aria-current={active ? "page" : undefined}
              onClick={() => setView(id)}
              className={cx(
                "relative flex h-9 items-center gap-2.5 rounded-md px-2.5 text-left text-sm transition-colors",
                active ? "bg-muted text-foreground" : "text-muted-foreground hover:bg-muted/60 hover:text-foreground",
              )}
            >
              <Icon className="size-4 shrink-0" />
              {!collapsed && <span className="truncate">{label}</span>}
              {!!count && (
                <span
                  role="img"
                  aria-label={`${count} unread`}
                  title={`${count} unread`}
                  className={cx("size-2 shrink-0 rounded-full bg-sky-500 ring-4 ring-sky-500/20", collapsed ? "absolute top-2 right-2" : "ml-auto")}
                />
              )}
              {id === "versions" && deploys && (
                <span className={cx("size-2 shrink-0 rounded-full ring-4", health, collapsed ? "absolute top-2 right-2" : "ml-auto")} aria-hidden />
              )}
            </button>
          );
        })}
        <button
          type="button"
          onClick={() => setCollapsed((c) => !c)}
          aria-label={collapsed ? "Expand menu" : "Collapse menu"}
          className="mt-auto flex h-9 items-center gap-2.5 rounded-md px-2.5 text-sm text-muted-foreground/70 transition-colors hover:text-foreground"
        >
          <PanelLeft className="size-4 shrink-0" />
          {!collapsed && <span>Collapse</span>}
        </button>
      </aside>

      <main className="flex min-w-0 flex-1 flex-col">
        {/* Phones: the same menu, as a row. */}
        <nav className="flex items-center gap-1 overflow-x-auto border-b px-4 py-2 md:hidden">
          <Link href="/" className={buttonClass("ghost", "md", "px-2")} aria-label="All tools">
            <ArrowLeft />
          </Link>
          {items.map(({ id, label }) => (
            <button key={id} type="button" onClick={() => setView(id)} className={buttonClass(view === id ? "outline" : "ghost")}>
              {label}
            </button>
          ))}
        </nav>

        {view === "app" ? (
          <AppView
            basics={basics}
            preview={preview}
            live={live}
            waiting={waiting && waiting.id !== preview ? waiting.id : null}
            onPreview={setPreview}
            onBackToLive={() => setPreview(null)}
            onDeployments={() => setView("versions")}
          />
        ) : view === "general" && deploys ? (
          <div className="mx-auto w-full max-w-5xl px-4 pb-24 sm:px-8">
            <GeneralView view={deploys} onChange={setDeploys} />
          </div>
        ) : view === "analytics" ? (
          <AnalyticsView toolId={basics.id} toolName={basics.name} initial={props.usage} />
        ) : isIssues(view) ? (
          <div className="mx-auto w-full max-w-5xl px-4 pb-24 sm:px-8">
            <IssuesView
              toolId={basics.id}
              owner={basics.owner}
              viewerName={props.viewerName}
              at={at}
              onNavigate={setAt}
              onUnread={setUnread}
            />
          </div>
        ) : (
          <div className="mx-auto w-full max-w-5xl px-4 pb-24 sm:px-8">
            {deploys && (
              <DeploysView
                initial={deploys}
                onChange={setDeploys}
                onPreview={(d) => {
                  setPreview(d === live ? null : d);
                  setView("app");
                }}
              />
            )}
          </div>
        )}
      </main>
    </div>
  );
}

function AppView(props: {
  basics: ToolBasics;
  preview: string | null;
  live: string | null;
  /** A preview newer than what's live, waiting to be looked at. */
  waiting: string | null;
  onPreview: (deploy: string) => void;
  onBackToLive: () => void;
  onDeployments: () => void;
}) {
  const { basics, preview } = props;
  if (!basics.published && !preview) {
    return (
      <div className="mx-auto mt-24 max-w-md px-6">
        <p className="text-xs font-medium tracking-wider text-muted-foreground uppercase">Not published</p>
        <h1 className="mt-3 text-2xl font-semibold tracking-tight">{basics.name} isn&apos;t live yet</h1>
        <p className="mt-2 text-sm leading-6 text-muted-foreground">
          {basics.manage ? "Nobody can open it until you publish a version." : `${basics.owner} hasn't published it yet.`}
        </p>
        {basics.manage && (
          <button type="button" onClick={props.onDeployments} className={buttonClass("primary", "md", "mt-6")}>
            See versions
          </button>
        )}
      </div>
    );
  }
  const src = frameSrc(basics.id, preview);
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex h-11 shrink-0 items-center justify-between gap-3 border-b px-4 text-sm">
        {preview ? (
          <span className="flex min-w-0 items-center gap-2">
            <span className="size-2 shrink-0 rounded-full bg-orange-500" />
            <span className="truncate">Preview: not what people see yet</span>
            <button type="button" onClick={props.onDeployments} className="ml-2 shrink-0 font-medium underline-offset-4 hover:underline">
              Publish it…
            </button>
            {props.live && (
              <button type="button" onClick={props.onBackToLive} className="ml-2 shrink-0 text-muted-foreground underline-offset-4 hover:text-foreground hover:underline">
                Back to live
              </button>
            )}
          </span>
        ) : (
          <span className="flex min-w-0 items-center gap-2 text-muted-foreground">
            <span className="size-2 shrink-0 rounded-full bg-emerald-500" />
            <span className="truncate">Live</span>
            {props.waiting && (
              <button type="button" onClick={() => props.onPreview(props.waiting!)} className="ml-2 flex shrink-0 items-center gap-1.5 rounded-sm bg-orange-500/10 px-2 py-0.5 text-xs font-medium text-orange-700 transition-colors hover:bg-orange-500/20 dark:text-orange-400">
                A newer version is ready · Preview it
              </button>
            )}
          </span>
        )}
        <a href={src} target="_blank" rel="noopener" className="flex shrink-0 items-center gap-1.5 text-muted-foreground hover:text-foreground">
          <ExternalLink className="size-3.5" />
          <span className="hidden sm:inline">Open in new tab</span>
        </a>
      </div>
      {/* Keyed by version, so switching starts the frame afresh. Sandboxed without any top-navigation
          flag, so a tool can never send this tab somewhere else (a lookalike sign-in page, say).
          allow-same-origin is safe here: the frame starts on Kuriko's own /open page (Kuriko's code),
          and tool code only ever runs after it moves to the tool's own address, which isn't Kuriko's.
          Popups (kuriko.connect) leave the sandbox so the connect page works normally. */}
      <iframe
        key={src}
        src={src}
        title={basics.name}
        sandbox={TOOL_FRAME_SANDBOX}
        className="min-h-[calc(100vh-2.75rem)] w-full flex-1 border-0 bg-background"
      />
    </div>
  );
}
