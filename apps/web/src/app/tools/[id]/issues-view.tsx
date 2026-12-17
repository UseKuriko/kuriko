"use client";

import { useCallback, useEffect, useState, type ReactNode } from "react";
import { ISSUE_LABELS, ISSUE_LIMITS, type IssueKind } from "@kuriko/access";
import type { IssueDetail, IssueFilter, IssueList } from "@/lib/issues.ts";
import { ArrowLeft, Bug, Check, ChevronUp, CircleCheck, CircleDot, Lightbulb, MessageSquare, Rocket, Settings, buttonClass, cx } from "@/components/ui.tsx";
import { ago as since } from "@/lib/ago.ts";

// A tool's feedback: feature requests and bug reports in one list, laid out like a repository's
// issues: Open/Closed tabs, numbered rows with labels, and an issue page with its timeline and a sidebar.

/** Where in the issues the page is: the list, one issue, or the new-issue form. */
export type IssueAt = number | "new" | null;

const COPY: Record<IssueKind, { title: string; note: string; noun: string; cta: string; placeholder: string; empty: string }> = {
  feature: {
    title: "Feature requests",
    note: "Ideas from the people who use this tool. Discuss them, vote, and see what gets built.",
    noun: "request",
    cta: "New request",
    placeholder: "What would you like, and why?",
    empty: "No feature requests yet.",
  },
  bug: {
    title: "Bug reports",
    note: "Something broken? Report it here and the tool's owner sees it.",
    noun: "report",
    cta: "Report a bug",
    placeholder: "What happened, and what did you expect?",
    empty: "No bug reports. Nice.",
  },
};

const LABEL_STYLE: Record<string, string> = {
  enhancement: "bg-violet-500/15 text-violet-700 dark:text-violet-300",
  bug: "bg-red-500/15 text-red-700 dark:text-red-400",
  ui: "bg-pink-500/15 text-pink-700 dark:text-pink-300",
  data: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-400",
  permissions: "bg-amber-500/15 text-amber-700 dark:text-amber-400",
  performance: "bg-sky-500/15 text-sky-700 dark:text-sky-400",
  question: "bg-muted text-muted-foreground",
};

const OPEN_ICON = "text-emerald-600 dark:text-emerald-500";
const CLOSED_ICON = "text-violet-600 dark:text-violet-400";

function ago(iso: string, now: number) {
  const s = Math.max(0, Math.round((now - new Date(iso).getTime()) / 1000));
  if (s < 45) return "just now";
  const m = Math.round(s / 60);
  if (m < 60) return `${m} minute${m === 1 ? "" : "s"} ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} hour${h === 1 ? "" : "s"} ago`;
  const d = Math.round(h / 24);
  return d < 30 ? `${d} day${d === 1 ? "" : "s"} ago` : `on ${new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" })}`;
}

const nameFor = (names: Record<string, string>, email: string) => names[email] ?? email.split("@")[0]!;
const initials = (name: string) =>
  name
    .split(/[\s.@_-]+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0]!.toUpperCase())
    .join("");

function Avatar({ name, className }: { name: string; className?: string }) {
  return (
    <span aria-hidden className={cx("flex size-8 shrink-0 items-center justify-center rounded-full bg-muted text-[11px] font-semibold text-foreground", className)}>
      {initials(name)}
    </span>
  );
}

function Labels({ labels }: { labels: string[] }) {
  return (
    <>
      {labels.map((l) => (
        <span key={l} className={cx("rounded-sm px-2 py-0.5 text-[11px] leading-none font-medium", LABEL_STYLE[l] ?? "bg-muted text-muted-foreground")}>
          {l}
        </span>
      ))}
    </>
  );
}

async function send<T>(url: string, body: unknown): Promise<T> {
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error((data as { error?: string }).error ?? `Something went wrong (${r.status}).`);
  return data as T;
}

function useNow() {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(t);
  }, []);
  return now;
}

export function IssuesView(props: {
  toolId: string;
  owner: string;
  viewerName: string;
  at: IssueAt;
  onNavigate: (at: IssueAt) => void;
  /** New unread counts, for the sidebar's badges (owners and admins only). */
  onUnread: (u: Record<IssueKind, number>) => void;
}) {
  const { toolId, at, onNavigate, onUnread } = props;
  const [list, setList] = useState<IssueList | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<IssueFilter>("all");
  // Which kind the new-issue form is for: the button that opened it.
  const [newKind, setNewKind] = useState<IssueKind>("feature");

  const refresh = useCallback(async () => {
    const r = await fetch(`/tools/${toolId}/issues?kind=all`, { cache: "no-store" });
    if (!r.ok) return setError("Couldn't load these. Try reloading the page.");
    const l = (await r.json()) as IssueList;
    setError(null);
    setList(l);
    if (l.unread) onUnread(l.unread);
  }, [toolId, onUnread]);

  // Fresh on every visit to the list, and now and then while it's open.
  useEffect(() => {
    if (at !== null) return;
    void refresh();
    const t = setInterval(() => document.visibilityState === "visible" && void refresh(), 20_000);
    return () => clearInterval(t);
  }, [at, refresh]);

  if (at === "new") return <NewIssue toolId={toolId} kind={newKind} onKind={setNewKind} onCancel={() => onNavigate(null)} onCreated={(n) => onNavigate(n)} />;
  if (typeof at === "number")
    return <IssuePage key={at} toolId={toolId} number={at} owner={props.owner} viewerName={props.viewerName} onBack={() => onNavigate(null)} onRead={refresh} />;
  return <IssueListView filter={filter} onFilter={setFilter} list={list} error={error} onOpen={onNavigate} onNew={(k) => (setNewKind(k), onNavigate("new"))} />;
}

// ------------------------------------------------------------------------------------------- list

function IssueListView(props: {
  filter: IssueFilter;
  onFilter: (f: IssueFilter) => void;
  list: IssueList | null;
  error: string | null;
  onOpen: (at: IssueAt) => void;
  onNew: (kind: IssueKind) => void;
}) {
  const { filter, list, error, onOpen } = props;
  const now = useNow();
  const [showOpen, setShowOpen] = useState(true);
  const issues = (list?.issues ?? []).filter((i) => filter === "all" || i.kind === filter);
  const noun = filter === "all" ? "feedback" : `${COPY[filter].noun}s`;
  const openCount = issues.filter((i) => i.open).length;
  const visible = issues.filter((i) => i.open === showOpen);

  return (
    <>
      <div className="mt-8 flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Feedback</h1>
          <p className="mt-2 text-sm text-muted-foreground">Ideas and problems from the people who use this tool. Vote, discuss, and see what changes.</p>
        </div>
        <div className="flex gap-2">
          <button type="button" onClick={() => props.onNew("bug")} className={buttonClass("outline")}>
            <Bug /> Report a bug
          </button>
          <button type="button" onClick={() => props.onNew("feature")} className={buttonClass("primary")}>
            <Lightbulb /> Request a feature
          </button>
        </div>
      </div>

      {error && <p className="mt-6 rounded-md border border-red-500/30 bg-red-500/5 px-4 py-3 text-sm text-red-700 dark:text-red-400">{error}</p>}

      <div className="mt-8 overflow-hidden rounded-md border">
        <div className="flex items-center gap-5 bg-muted/40 px-4 py-3 text-sm" role="tablist">
          {[
            { open: true, Icon: CircleDot, label: `${openCount} Open` },
            { open: false, Icon: CircleCheck, label: `${issues.length - openCount} Closed` },
          ].map(({ open, Icon, label }) => (
            <button
              key={String(open)}
              type="button"
              role="tab"
              aria-selected={showOpen === open}
              onClick={() => setShowOpen(open)}
              className={cx("flex items-center gap-1.5 transition-colors", showOpen === open ? "font-semibold text-foreground" : "text-muted-foreground hover:text-foreground")}
            >
              <Icon className="size-4" /> {list ? label : open ? "Open" : "Closed"}
            </button>
          ))}
          <div role="radiogroup" aria-label="Kind" className="ml-auto flex items-center gap-0.5 rounded-md border bg-background p-0.5 text-xs">
            {(
              [
                ["all", "All"],
                ["feature", "Requests"],
                ["bug", "Bugs"],
              ] as const
            ).map(([f, label]) => (
              <button
                key={f}
                type="button"
                role="radio"
                aria-checked={filter === f}
                onClick={() => props.onFilter(f)}
                className={cx("rounded-[4px] px-2 py-1 transition-colors", filter === f ? "bg-muted font-medium text-foreground" : "text-muted-foreground hover:text-foreground")}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
        {list && visible.length === 0 && (
          <div className="border-t px-4 py-14 text-center">
            {showOpen ? <CircleDot className="mx-auto size-6 text-muted-foreground" /> : <CircleCheck className="mx-auto size-6 text-muted-foreground" />}
            <p className="mt-3 text-sm font-medium">{issues.length === 0 ? (filter === "all" ? "No feedback yet." : COPY[filter].empty) : showOpen ? `No open ${noun}.` : `No closed ${noun}.`}</p>
          </div>
        )}
        {!list && !error && <div className="h-28 animate-pulse border-t bg-muted/20" />}
        {visible.map((i) => (
          <button
            key={i.number}
            type="button"
            onClick={() => onOpen(i.number)}
            className={cx(
              "flex w-full items-start gap-3 border-t px-4 py-3 text-left transition-colors hover:bg-muted/40",
              i.unread && "bg-sky-500/[0.07] shadow-[inset_2px_0_0_var(--color-sky-500)] hover:bg-sky-500/10",
            )}
          >
            {i.open ? <CircleDot className={cx("mt-0.5 size-4 shrink-0", OPEN_ICON)} /> : <CircleCheck className={cx("mt-0.5 size-4 shrink-0", CLOSED_ICON)} />}
            <span title={i.kind === "bug" ? "Bug report" : "Feature request"} className="mt-0.5 shrink-0 text-muted-foreground">
              {i.kind === "bug" ? <Bug className="size-4" /> : <Lightbulb className="size-4" />}
              <span className="sr-only">{i.kind === "bug" ? "Bug report" : "Feature request"}</span>
            </span>
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <span className="text-sm font-semibold">{i.title}</span>
                {i.unread && <span className="rounded-sm bg-sky-500 px-1.5 py-px text-[10px] font-semibold text-white">New</span>}
                <Labels labels={i.labels} />
              </div>
              <p className="mt-1 text-xs text-muted-foreground">
                #{i.number} opened {ago(i.createdAt, now)} by {nameFor(list!.names, i.author)}
              </p>
            </div>
            <span className={cx("flex w-10 items-center gap-1 text-xs", i.voted ? "text-foreground" : "text-muted-foreground")} title={`${i.votes} vote${i.votes === 1 ? "" : "s"}`}>
              <ChevronUp className="size-3.5" /> {i.votes}
            </span>
            <span className="flex w-10 items-center gap-1 text-xs text-muted-foreground" title={`${i.comments} comment${i.comments === 1 ? "" : "s"}`}>
              {i.comments > 0 && (
                <>
                  <MessageSquare className="size-3.5" /> {i.comments}
                </>
              )}
            </span>
          </button>
        ))}
      </div>
    </>
  );
}

// ------------------------------------------------------------------------------------------ issue

type Detail = { issue: IssueDetail; names: Record<string, string>; triage: boolean };

function IssuePage(props: { toolId: string; number: number; owner: string; viewerName: string; onBack: () => void; onRead: () => void }) {
  const { toolId, number, onBack, onRead } = props;
  const now = useNow();
  const [view, setView] = useState<Detail | null>(null);
  const [missing, setMissing] = useState(false);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const url = `/tools/${toolId}/issues/${number}`;

  useEffect(() => {
    let live = true;
    void (async () => {
      const r = await fetch(url, { cache: "no-store" });
      if (!live) return;
      if (!r.ok) return setMissing(true);
      setView(await r.json());
      onRead(); // opening it read it: the badges follow
    })();
    return () => {
      live = false;
    };
  }, [url, onRead]);

  async function act(action: string, extra: Record<string, unknown> = {}) {
    setBusy(action);
    setError(null);
    try {
      setView(await send<Detail>(url, { action, ...extra }));
      if (action === "comment") setDraft("");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  }

  const back = (
    <button type="button" onClick={onBack} className="mt-8 flex items-center gap-1.5 text-sm text-muted-foreground transition-colors hover:text-foreground">
      <ArrowLeft className="size-4" /> Feedback
    </button>
  );
  if (missing)
    return (
      <>
        {back}
        <p className="mt-6 text-sm text-muted-foreground">There&apos;s no #{number} here.</p>
      </>
    );
  if (!view)
    return (
      <>
        {back}
        <div className="mt-6 h-40 animate-pulse rounded-md bg-muted/30" />
      </>
    );

  const { issue, names, triage } = view;
  const c = COPY[issue.kind];
  const comments = issue.events.filter((e) => e.kind === "comment").length;

  return (
    <>
      {back}
      <h1 className="mt-4 text-2xl font-semibold tracking-tight text-pretty md:text-3xl">
        {issue.title} <span className="font-light text-muted-foreground">#{issue.number}</span>
      </h1>
      <div className="mt-3 flex flex-wrap items-center gap-2.5 border-b pb-6 text-sm text-muted-foreground">
        <span className={cx("flex items-center gap-1.5 rounded-sm px-3 py-1 text-sm font-medium text-white", issue.open ? "bg-emerald-600" : "bg-violet-600")}>
          {issue.open ? <CircleDot className="size-4" /> : <CircleCheck className="size-4" />}
          {issue.open ? "Open" : "Closed"}
        </span>
        <span>
          <span className="font-semibold text-foreground">{nameFor(names, issue.author)}</span> opened this {ago(issue.createdAt, now)} · {comments} comment{comments === 1 ? "" : "s"}
        </span>
      </div>

      <div className="mt-6 flex flex-col gap-8 md:flex-row">
        <div className="min-w-0 flex-1">
          <ol className="relative flex flex-col gap-4">
            {/* GitHub's timeline line, behind the entries. */}
            <span aria-hidden className="absolute top-0 bottom-0 left-[3.75rem] hidden w-px bg-border sm:block" />
            <Entry name={nameFor(names, issue.author)} when={ago(issue.createdAt, now)} author>
              {issue.body ? issue.body : <em className="text-muted-foreground">No description provided.</em>}
            </Entry>
            {issue.events.map((e) =>
              e.kind === "comment" ? (
                <Entry key={e.id} name={nameFor(names, e.author)} when={ago(e.at, now)} author={e.author === issue.author}>
                  {e.body}
                </Entry>
              ) : (
                <li key={e.id} className="relative flex items-center gap-3 py-1 text-sm text-muted-foreground sm:pl-[2.75rem]">
                  <span className={cx("flex size-8 items-center justify-center rounded-full text-white ring-4 ring-background", e.kind === "closed" ? "bg-violet-600" : "bg-emerald-600")}>
                    {e.kind === "closed" ? <CircleCheck className="size-4" /> : <CircleDot className="size-4" />}
                  </span>
                  <span>
                    <span className="font-semibold text-foreground">{nameFor(names, e.author)}</span> {e.kind === "closed" ? (e.deploymentId ? "published the version that fixes this" : "closed this") : "reopened this"} {ago(e.at, now)}
                  </span>
                </li>
              ),
            )}
          </ol>

          <div className="relative mt-6 flex gap-3 border-t pt-6">
            <Avatar name={props.viewerName} className="hidden sm:flex" />
            <div className="min-w-0 flex-1 overflow-hidden rounded-md border bg-card focus-within:ring-3 focus-within:ring-ring/30">
              <p className="border-b bg-muted/40 px-3 py-2 text-xs font-medium">Add a comment</p>
              <textarea
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && draft.trim()) void act("comment", { body: draft });
                }}
                placeholder="Leave a comment"
                aria-label="Comment"
                rows={4}
                maxLength={ISSUE_LIMITS.body}
                className="block w-full resize-y bg-transparent p-3 text-sm leading-6 outline-none placeholder:text-muted-foreground"
              />
              <div className="flex flex-wrap items-center justify-end gap-2 border-t p-2">
                {error && <p className="mr-auto px-1 text-xs text-red-600 dark:text-red-400">{error}</p>}
                {issue.canClose && (
                  <button type="button" disabled={!!busy} onClick={() => void act(issue.open ? "close" : "reopen")} className={buttonClass("outline")}>
                    {issue.open ? <CircleCheck className={CLOSED_ICON} /> : <CircleDot className={OPEN_ICON} />}
                    {issue.open ? `Close ${c.noun}` : `Reopen ${c.noun}`}
                  </button>
                )}
                <button type="button" disabled={!draft.trim() || !!busy} onClick={() => void act("comment", { body: draft })} className={buttonClass("primary")}>
                  {busy === "comment" ? "Commenting…" : "Comment"}
                </button>
              </div>
            </div>
          </div>
        </div>

        <aside className="flex w-full shrink-0 flex-col divide-y text-sm md:w-60">
          <Side title="Assignee">
            <span className="flex items-center gap-2">
              <Avatar name={nameFor(names, props.owner)} className="size-5 text-[9px]" />
              {nameFor(names, props.owner)}
            </span>
          </Side>
          {issue.fixes.length > 0 && (
            <Side title="Fixed by">
              <ul className="space-y-2">
                {issue.fixes.map((f) => (
                  <li key={f.deploy}>
                    <a
                      href={f.live ? `/tools/${toolId}` : `/tools/${toolId}?preview=${f.deploy}`}
                      className="flex items-start gap-2 rounded-md border px-2.5 py-2 transition-colors hover:bg-muted"
                    >
                      <Rocket className={cx("mt-0.5 size-4 shrink-0", f.live ? "text-emerald-500" : "text-orange-500")} />
                      <span className="min-w-0">
                        <span className="block font-medium">{f.live ? "Live now" : "In a preview"}</span>
                        <span className="block text-xs text-muted-foreground">
                          The version from {since(f.at, now)}
                          {f.live ? "" : ", waiting to be published"}
                        </span>
                      </span>
                    </a>
                  </li>
                ))}
              </ul>
            </Side>
          )}
          <LabelsSide labels={issue.labels} editable={triage} busy={busy === "labels"} onSave={(labels) => void act("labels", { labels })} />
          <Side title="Votes">
            <button
              type="button"
              disabled={!!busy}
              aria-pressed={issue.voted}
              onClick={() => void act("vote", { voted: !issue.voted })}
              className={cx(
                "flex items-center gap-1.5 rounded-md border px-2.5 py-1.5 transition-colors",
                issue.voted ? "border-sky-500/50 bg-sky-500/10 text-sky-700 dark:text-sky-300" : "text-muted-foreground hover:bg-muted hover:text-foreground",
              )}
            >
              <ChevronUp className="size-4" /> {issue.votes}
              <span className="ml-1 text-xs">{issue.voted ? "Voted" : "Vote"}</span>
            </button>
          </Side>
        </aside>
      </div>
    </>
  );
}

function Entry({ name, when, author, children }: { name: string; when: string; author: boolean; children: ReactNode }) {
  return (
    <li className="relative flex gap-3">
      <Avatar name={name} className="hidden sm:flex" />
      <div className="relative min-w-0 flex-1 overflow-hidden rounded-md border bg-card">
        <div className="flex items-center gap-2 border-b bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
          <span className="font-semibold text-foreground">{name}</span> commented {when}
          {author && <span className="ml-auto rounded-sm border px-1.5 py-px text-[10px]">Author</span>}
        </div>
        <div className="px-3 py-3 text-sm leading-6 break-words whitespace-pre-wrap">{children}</div>
      </div>
    </li>
  );
}

function Side({ title, action, children }: { title: string; action?: ReactNode; children: ReactNode }) {
  return (
    <div className="py-4 first:pt-0">
      <div className="mb-2 flex items-center justify-between text-xs font-semibold text-muted-foreground">
        {title}
        {action}
      </div>
      {children}
    </div>
  );
}

/** Labels in the sidebar; owners and admins edit them in place, like a repository's maintainers. */
function LabelsSide({ labels, editable, busy, onSave }: { labels: string[]; editable: boolean; busy: boolean; onSave: (labels: string[]) => void }) {
  const [editing, setEditing] = useState(false);
  const [picked, setPicked] = useState(labels);
  useEffect(() => setPicked(labels), [labels]);
  const toggle = (l: string) => setPicked((p) => (p.includes(l) ? p.filter((x) => x !== l) : [...p, l]));

  return (
    <Side
      title="Labels"
      action={
        editable && (
          <button
            type="button"
            aria-label="Edit labels"
            aria-expanded={editing}
            onClick={() => setEditing((e) => !e)}
            className="rounded p-0.5 text-muted-foreground hover:text-foreground"
          >
            <Settings className="size-3.5" />
          </button>
        )
      }
    >
      {editing ? (
        <div className="rounded-md border bg-card p-1">
          {ISSUE_LABELS.map((l) => (
            <button key={l} type="button" onClick={() => toggle(l)} className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left hover:bg-muted">
              <span className="flex size-4 items-center justify-center">{picked.includes(l) && <Check className="size-3.5" />}</span>
              <Labels labels={[l]} />
            </button>
          ))}
          <div className="mt-1 flex justify-end gap-1.5 border-t p-1 pt-2">
            <button type="button" onClick={() => (setPicked(labels), setEditing(false))} className={buttonClass("ghost", "sm")}>
              Cancel
            </button>
            <button type="button" disabled={busy} onClick={() => (onSave(picked), setEditing(false))} className={buttonClass("primary", "sm")}>
              Apply
            </button>
          </div>
        </div>
      ) : labels.length ? (
        <div className="flex flex-wrap gap-1.5">
          <Labels labels={labels} />
        </div>
      ) : (
        <p className="text-muted-foreground">None yet</p>
      )}
    </Side>
  );
}

// ------------------------------------------------------------------------------------------- new

function NewIssue({ toolId, kind, onKind, onCancel, onCreated }: { toolId: string; kind: IssueKind; onKind: (k: IssueKind) => void; onCancel: () => void; onCreated: (n: number) => void }) {
  const c = COPY[kind];
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit() {
    setBusy(true);
    setError(null);
    try {
      const { number } = await send<{ number: number }>(`/tools/${toolId}/issues`, { kind, title, body });
      onCreated(number);
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  }

  return (
    <>
      <button type="button" onClick={onCancel} className="mt-8 flex items-center gap-1.5 text-sm text-muted-foreground transition-colors hover:text-foreground">
        <ArrowLeft className="size-4" /> Feedback
      </button>
      <h1 className="mt-4 text-2xl font-semibold tracking-tight">{c.cta}</h1>
      <div role="radiogroup" aria-label="Kind" className="mt-4 inline-flex rounded-md border p-0.5 text-sm">
        {(
          [
            ["feature", "Feature request", Lightbulb],
            ["bug", "Bug report", Bug],
          ] as const
        ).map(([k, label, Icon]) => (
          <button
            key={k}
            type="button"
            role="radio"
            aria-checked={kind === k}
            onClick={() => onKind(k)}
            className={cx("flex items-center gap-1.5 rounded-[4px] px-3 py-1.5 transition-colors", kind === k ? "bg-muted font-medium" : "text-muted-foreground hover:text-foreground")}
          >
            <Icon className="size-4" /> {label}
          </button>
        ))}
      </div>
      <form
        className="mt-6 flex max-w-3xl flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (title.trim() && !busy) void submit();
        }}
      >
        <label className="flex flex-col gap-1.5 text-sm font-medium">
          Title
          <input
            autoFocus
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            maxLength={ISSUE_LIMITS.title}
            placeholder="Title"
            className="h-10 rounded-md border bg-card px-3 text-sm font-normal outline-none placeholder:text-muted-foreground focus-visible:ring-3 focus-visible:ring-ring/30"
          />
        </label>
        <div className="overflow-hidden rounded-md border bg-card focus-within:ring-3 focus-within:ring-ring/30">
          <p className="border-b bg-muted/40 px-3 py-2 text-xs font-medium">Description</p>
          <textarea
            value={body}
            onChange={(e) => setBody(e.target.value)}
            maxLength={ISSUE_LIMITS.body}
            placeholder={c.placeholder}
            aria-label="Description"
            rows={8}
            className="block w-full resize-y bg-transparent p-3 text-sm leading-6 outline-none placeholder:text-muted-foreground"
          />
        </div>
        <div className="flex items-center justify-end gap-2">
          {error && <p className="mr-auto text-sm text-red-600 dark:text-red-400">{error}</p>}
          <button type="button" onClick={onCancel} className={buttonClass("outline")}>
            Cancel
          </button>
          <button type="submit" disabled={!title.trim() || busy} className={buttonClass("primary")}>
            {busy ? "Submitting…" : `Submit ${c.noun}`}
          </button>
        </div>
      </form>
    </>
  );
}
