"use client";

// Who a tool is shared with: teams and people (as viewers, editors or builders), and everyone (viewers or editors). One search box
// finds both, teams first; anything not found can be added as typed. Changes go to the gateway
// (through /tools/<id>/action), which checks them and records them in the audit log, the same as
// share_tool from Claude.
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { ToolView } from "@/lib/tool-page.ts";
import { Lock, X, buttonClass, cx } from "@/components/ui.tsx";

type Role = "viewer" | "editor" | "builder";
type EveryoneRole = Exclude<Role, "builder">;
type Change = { everyone?: "off" | EveryoneRole; share?: { kind: "person" | "team"; who: string; role: Role | null }[] };
type Options = { directory: boolean; teams: { team: string; name: string }[]; people: { email: string; name: string; image: string | null }[] };
type Pick = { kind: "team" | "person"; who: string; label: string; sub: string; image?: string | null; typed?: true };

const ROLE_LABEL: Record<Role, string> = { viewer: "Can view", editor: "Can edit", builder: "Can build" };
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const initials = (name: string) =>
  name.replace(/@.*/, "").split(/[\s._-]+/).map((w) => w[0]).filter(Boolean).slice(0, 2).join("").toUpperCase() || "?";

/** A person's picture from sign-in, or their initials if there's none (or it doesn't load). */
function Avatar({ name, image, size = "size-8" }: { name: string; image?: string | null; size?: string }) {
  const [broken, setBroken] = useState(false);
  const round = cx("inline-flex shrink-0 items-center justify-center overflow-hidden rounded-full bg-muted text-[11px] font-medium text-muted-foreground", size);
  return image && !broken ? (
    <img src={image} alt="" referrerPolicy="no-referrer" onError={() => setBroken(true)} className={cx(round, "object-cover")} />
  ) : (
    <span aria-hidden className={round}>{initials(name)}</span>
  );
}

/** The round mark beside a team, or everyone, so every row lines up with people's pictures. */
function Mark({ children, size = "size-8" }: { children: ReactNode; size?: string }) {
  return <span aria-hidden className={cx("inline-flex shrink-0 items-center justify-center rounded-full bg-muted text-muted-foreground", size)}>{children}</span>;
}
const TeamGlyph = () => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="size-4">
    <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8M22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75" />
  </svg>
);
const EveryoneGlyph = () => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="size-4">
    <circle cx="12" cy="12" r="10" />
    <path d="M2 12h20M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z" />
  </svg>
);

export function shareSummary(s: ToolView["sharing"]) {
  if (s.everyone !== "off") return "Everyone";
  const n = s.people.length + s.teams.length;
  return n === 0 ? "Only me" : `${n} ${n === 1 ? "team or person" : "teams and people"}`;
}

function RoleSelect({ value, onChange, disabled, label }: { value: Role; onChange: (r: Role) => void; disabled?: boolean; label: string }) {
  return (
    <select
      aria-label={label}
      value={value}
      disabled={disabled}
      onChange={(e) => onChange(e.target.value as Role)}
      className="h-8 rounded-md border bg-background pl-2 text-sm text-foreground disabled:opacity-60"
    >
      <option value="viewer">{ROLE_LABEL.viewer}</option>
      <option value="editor">{ROLE_LABEL.editor}</option>
      <option value="builder" title="Can also change the tool: its code, versions and publishing. Needs Kuriko's Builder role.">{ROLE_LABEL.builder}</option>
    </select>
  );
}

export function SharePanel({ view, onChanged, size = "md", label }: { view: ToolView; onChanged: () => Promise<void>; size?: "sm" | "md"; label?: string }) {
  const s = view.sharing;
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);

  async function change(c: Change) {
    setBusy(true);
    setError(null);
    setNote(null);
    try {
      const r = await fetch(`/tools/${view.id}/action`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "sharing", ...c }) });
      const out = (await r.json().catch(() => ({}))) as { error?: string; waiting?: string };
      if (!r.ok) setError(out.error ?? "That didn't work. Try again.");
      else if (out.waiting) setNote("Sharing with everyone waits for a Kuriko admin's review. Everything else is done.");
      await onChanged();
      return r.ok;
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    if (!open) return;
    const esc = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("keydown", esc);
    return () => document.removeEventListener("keydown", esc);
  }, [open]);

  return (
    <>
      <button type="button" data-dismiss-card onClick={() => setOpen(true)} className={buttonClass("outline", size)}>
        {s.everyone === "off" && s.people.length + s.teams.length === 0 && <Lock className="size-3.5" />}
        {label ?? `Share · ${shareSummary(s)}`}
      </button>
      {/* On the page itself, not inside whatever holds the button (a hover card would trap it). */}
      {open &&
        createPortal(
        <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-black/40 px-4 py-[10vh]" onMouseDown={(e) => e.target === e.currentTarget && setOpen(false)}>
          <div role="dialog" aria-modal="true" aria-label={`Share ${view.name}`} className="w-full max-w-lg rounded-xl border bg-background p-5 shadow-lg">
            <div className="flex items-center justify-between gap-3">
              <h2 className="text-base font-semibold">Share {view.name}</h2>
              <button type="button" aria-label="Close" onClick={() => setOpen(false)} className={buttonClass("ghost", "sm")}>
                <X className="size-4" />
              </button>
            </div>

            <Finder view={view} busy={busy} onAdd={(p, role) => change({ share: [{ kind: p.kind, who: p.who, role }] })} />

            <p className="mt-5 text-xs font-medium text-muted-foreground">Who has access</p>
            <ul className="mt-1 divide-y text-sm">
              <li className="flex items-center justify-between gap-3 py-2">
                <div className="flex min-w-0 items-center gap-3">
                  <Mark><EveryoneGlyph /></Mark>
                  <div className="min-w-0">
                    <p className="font-medium">Everyone</p>
                    <p className="text-xs text-muted-foreground">Anyone at the company{view.live ? "" : ", once it's published"}</p>
                  </div>
                </div>
                <select
                  aria-label="What everyone can do"
                  value={s.everyone}
                  disabled={busy}
                  onChange={(e) => void change({ everyone: e.target.value as "off" | EveryoneRole })}
                  className="h-8 rounded-md border bg-background pl-2 text-sm disabled:opacity-60"
                >
                  <option value="off">No access</option>
                  <option value="viewer">{ROLE_LABEL.viewer}</option>
                  <option value="editor">{ROLE_LABEL.editor}</option>
                </select>
              </li>
              {s.teams.map((t) => (
                <Row
                  key={`t:${t.team}`}
                  lead={<Mark><TeamGlyph /></Mark>}
                  title={t.team}
                  sub={t.checked && !t.checked.found ? null : `Team${t.checked ? ` · ${t.checked.members} ${t.checked.members === 1 ? "person" : "people"}` : ""}`}
                  warn={t.checked && !t.checked.found ? "Your directory has no such group. Check the spelling" : null}
                  role={t.role}
                  busy={busy}
                  onRole={(r) => void change({ share: [{ kind: "team", who: t.team, role: r }] })}
                />
              ))}
              {s.people.map((p) => (
                <Row
                  key={`p:${p.email}`}
                  lead={<Avatar name={p.name ?? p.email} image={p.image} />}
                  title={p.name ?? p.email}
                  sub={p.name ? p.email : "Hasn't signed in yet"}
                  role={p.role}
                  busy={busy}
                  onRole={(r) => void change({ share: [{ kind: "person", who: p.email, role: r }] })}
                />
              ))}
            </ul>

            {error && <p className="mt-3 text-sm text-red-700 dark:text-red-400">{error}</p>}
            {note && <p className="mt-3 text-sm text-amber-700 dark:text-amber-400">{note}</p>}
            <p className="mt-4 text-xs text-muted-foreground">
              Viewers read what the tool keeps; editors also add and change it. Whoever you share with, they only open it if their access covers every data source it reads.
            </p>
          </div>
        </div>,
          document.body,
        )}
    </>
  );
}

/** One team or person with access: what they can do, or remove them. */
function Row({ lead, title, sub, warn, role, busy, onRole }: { lead: ReactNode; title: string; sub: string | null; warn?: string | null; role: Role; busy: boolean; onRole: (r: Role | null) => void }) {
  return (
    <li className="flex items-center justify-between gap-3 py-2">
      <div className="flex min-w-0 items-center gap-3">
        {lead}
        <div className="min-w-0">
          <p className="truncate font-medium">{title}</p>
          {warn ? <p className="text-xs text-red-700 dark:text-red-400">{warn}</p> : <p className="truncate text-xs text-muted-foreground">{sub}</p>}
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-1">
        <RoleSelect value={role} disabled={busy} label={`What ${title} can do`} onChange={onRole} />
        <button type="button" aria-label={`Stop sharing with ${title}`} disabled={busy} onClick={() => onRole(null)} className={buttonClass("ghost", "sm")}>
          <X className="size-3.5" />
        </button>
      </div>
    </li>
  );
}

/** The search box: teams and people in one dropdown, teams first, and whatever's typed if it isn't there. */
function Finder({ view, busy, onAdd }: { view: ToolView; busy: boolean; onAdd: (p: Pick, role: Role) => Promise<boolean> }) {
  const [q, setQ] = useState("");
  const [role, setRole] = useState<Role>("editor");
  const [options, setOptions] = useState<Options | null>(null);
  const [showing, setShowing] = useState(false);
  const [at, setAt] = useState(0);
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!showing) return;
    const ctrl = new AbortController();
    const t = setTimeout(async () => {
      try {
        const r = await fetch(`/tools/${view.id}/share-options?q=${encodeURIComponent(q.trim())}`, { signal: ctrl.signal, cache: "no-store" });
        if (r.ok) setOptions(await r.json());
      } catch {}
    }, 150);
    return () => (clearTimeout(t), ctrl.abort());
  }, [q, showing, view.id]);

  useEffect(() => {
    const away = (e: MouseEvent) => box.current && !box.current.contains(e.target as Node) && setShowing(false);
    document.addEventListener("mousedown", away);
    return () => document.removeEventListener("mousedown", away);
  }, []);

  const { teams, people } = useMemo(() => {
    const has = new Set([...view.sharing.teams.map((t) => `team:${t.team}`), ...view.sharing.people.map((p) => `person:${p.email}`)]);
    const typed = q.trim();
    const teams: Pick[] = (options?.teams ?? []).filter((t) => !has.has(`team:${t.team}`)).map((t) => ({ kind: "team", who: t.team, label: t.name || t.team, sub: t.name ? t.team : "Team" }));
    const people: Pick[] = (options?.people ?? []).filter((p) => !has.has(`person:${p.email.toLowerCase()}`)).map((p) => ({ kind: "person", who: p.email, label: p.name, sub: p.email, image: p.image }));
    // Not in the list: add it as typed (a person only by email; a team as the IdP names it).
    if (typed && !teams.some((t) => t.who.toLowerCase() === typed.toLowerCase()) && !has.has(`team:${typed}`))
      teams.push({ kind: "team", who: typed, label: `Add “${typed}” as a team`, sub: options?.directory ? "Not in your directory's groups" : "As your identity provider names the group", typed: true });
    if (typed && EMAIL.test(typed) && !people.some((p) => p.who.toLowerCase() === typed.toLowerCase()) && !has.has(`person:${typed.toLowerCase()}`))
      people.push({ kind: "person", who: typed, label: `Add ${typed}`, sub: "Hasn't signed in to Kuriko yet", typed: true });
    return { teams, people };
  }, [options, q, view.sharing]);
  const all = [...teams, ...people];

  async function choose(p: Pick | undefined) {
    if (!p || busy) return;
    if (await onAdd(p, role)) {
      setQ("");
      setAt(0);
    }
  }

  const section = (title: string, items: Pick[], offset: number, empty: string) => (
    <div role="group" aria-label={title}>
      <p className="px-3 pt-2 pb-1 text-xs font-medium text-muted-foreground">{title}</p>
      {items.length === 0 && <p className="px-3 pb-2 text-xs text-muted-foreground">{empty}</p>}
      {items.map((p, i) => (
        <button
          key={`${p.kind}:${p.who}:${p.typed ? "typed" : ""}`}
          type="button"
          role="option"
          aria-selected={at === offset + i}
          onMouseEnter={() => setAt(offset + i)}
          onClick={() => void choose(p)}
          className={cx("flex w-full items-center gap-2.5 px-3 py-1.5 text-left", at === offset + i && "bg-muted")}
        >
          {p.kind === "person" ? <Avatar name={p.typed ? p.who : p.label} image={p.image} size="size-7" /> : <Mark size="size-7"><TeamGlyph /></Mark>}
          <span className="flex min-w-0 flex-col">
            <span className="truncate text-sm">{p.label}</span>
            <span className="truncate text-xs text-muted-foreground">{p.sub}</span>
          </span>
        </button>
      ))}
    </div>
  );

  return (
    <div className="relative mt-4" ref={box}>
      <div className="flex items-center gap-2">
        <input
          role="combobox"
          aria-expanded={showing}
          aria-controls={`share-${view.id}-options`}
          aria-label="Search for a team or person"
          value={q}
          onFocus={() => setShowing(true)}
          onChange={(e) => (setQ(e.target.value), setAt(0), setShowing(true))}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown") (e.preventDefault(), setShowing(true), setAt((a) => Math.min(a + 1, all.length - 1)));
            else if (e.key === "ArrowUp") (e.preventDefault(), setAt((a) => Math.max(a - 1, 0)));
            else if (e.key === "Enter") (e.preventDefault(), void choose(all[at]));
            else if (e.key === "Escape" && showing) (e.stopPropagation(), setShowing(false));
          }}
          placeholder="Search teams and people"
          className="h-9 min-w-0 flex-1 rounded-md border bg-background px-3 text-sm"
        />
        <RoleSelect value={role} onChange={setRole} label="What they'll be able to do" />
      </div>
      {showing && (
        <div id={`share-${view.id}-options`} role="listbox" className="absolute inset-x-0 z-10 mt-1 max-h-80 overflow-y-auto rounded-lg border bg-background py-1 shadow-md">
          {section("Teams", teams, 0, options?.directory === false ? "Type a group to add it as a team." : "No teams match.")}
          {section("People", people, teams.length, "No one who has signed in matches. Type an email to add someone.")}
        </div>
      )}
    </div>
  );
}
