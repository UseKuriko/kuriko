"use client";

import { useEffect, useState, type ReactNode } from "react";
import type { ToolView } from "@/lib/tool-page.ts";
import { SharePanel, shareSummary } from "./share-panel.tsx";
import { Check, buttonClass } from "@/components/ui.tsx";

const post = async (tool: string, body: Record<string, unknown>) => {
  const r = await fetch(`/tools/${tool}/action`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { ok: r.ok, body: (await r.json().catch(() => ({}))) as { error?: string; name?: string; description?: string } };
};

/** A tool's own settings, for its owner or an admin: what it's called, who it's shared with, and archiving it. */
export function GeneralView({ view, onChange }: { view: ToolView; onChange: (v: ToolView) => void }) {
  const [name, setName] = useState(view.name);
  const [description, setDescription] = useState(view.description);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const dirty = name.trim() !== view.name || description.trim() !== view.description;
  useEffect(() => {
    if (!saved) return;
    const t = setTimeout(() => setSaved(false), 2500);
    return () => clearTimeout(t);
  }, [saved]);

  const refresh = async () => {
    const r = await fetch(`/tools/${view.id}/state`, { cache: "no-store" });
    if (r.ok) onChange(await r.json());
  };

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setSaving(true);
    setError(null);
    const r = await post(view.id, { action: "details", name, description });
    setSaving(false);
    if (!r.ok) return setError(r.body.error ?? "That didn't save. Try again.");
    onChange({ ...view, name: r.body.name ?? name, description: r.body.description ?? description });
    setSaved(true);
  }

  // The first sentence is what the home page shows.
  const firstLength = (description.trim().split(/(?<=[.!?])\s+|\n/)[0] ?? "").length;

  return (
    <div className="mt-8 space-y-10">
      <header>
        <h1 className="text-3xl font-semibold tracking-[-0.03em]">General</h1>
        <p className="mt-1 text-sm text-muted-foreground">How {view.name} is named, described and shared.</p>
      </header>

      <Block title="Name and description" detail="What everyone who can open it sees.">
        <form onSubmit={save} className="space-y-4">
          <label className="block">
            <span className="text-sm font-medium">Name</span>
            <input value={name} onChange={(e) => setName(e.target.value)} maxLength={100} required className={FIELD} />
          </label>
          <label className="block">
            <span className="text-sm font-medium">Description</span>
            <textarea value={description} onChange={(e) => setDescription(e.target.value)} maxLength={2000} required rows={4} className={`${FIELD} h-auto py-2 leading-relaxed`} />
            <span className="mt-1.5 block text-xs text-muted-foreground">
              Start with one sentence saying what it is: that&apos;s what the home page shows{firstLength > 140 ? " (yours is long, so it's cut)" : ""}. Anything after it is for Claude.
            </span>
          </label>
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
          <div className="flex items-center gap-3">
            <button type="submit" disabled={!dirty || saving} className={buttonClass("primary")}>
              {saving ? "Saving…" : "Save"}
            </button>
            {saved && (
              <span role="status" className="flex items-center gap-1.5 text-sm text-muted-foreground">
                <Check className="size-4 text-emerald-500" /> Saved
              </span>
            )}
          </div>
        </form>
      </Block>

      <Block title="Sharing" detail="Who can open it, change its records, or build it.">
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border px-4 py-3">
          <p className="text-sm">
            Shared with <span className="font-medium">{shareSummary(view.sharing).replace(/^Only me$/, "only you").replace(/^Everyone$/, "everyone")}</span>
            {!view.live && <span className="text-muted-foreground">. They can open it once it&apos;s published.</span>}
          </p>
          <SharePanel view={view} onChanged={refresh} />
        </div>
      </Block>

      <Block title="Archive" detail="Close it to everyone, keeping everything.">
        <Archive view={view} />
      </Block>
    </div>
  );
}

const FIELD = "mt-1.5 h-9 w-full rounded-md border bg-background px-3 text-sm outline-none focus-visible:ring-3 focus-visible:ring-ring/40";

function Block({ title, detail, children }: { title: string; detail: string; children: ReactNode }) {
  return (
    <section className="grid gap-4 md:grid-cols-[14rem_minmax(0,1fr)] md:gap-10">
      <div>
        <h2 className="font-medium">{title}</h2>
        <p className="mt-1 text-sm text-muted-foreground">{detail}</p>
      </div>
      <div>{children}</div>
    </section>
  );
}

function Archive({ view }: { view: ToolView }) {
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function archive() {
    setBusy(true);
    setError(null);
    const r = await post(view.id, { action: "archive" });
    if (r.ok) return window.location.assign("/");
    setError(r.body.error ?? "That didn't work. Try again.");
    setBusy(false);
  }
  return (
    <div className="rounded-lg border border-destructive/25 px-4 py-3">
      <p className="text-sm text-muted-foreground">
        Nobody can open {view.name} or change its records until you restore it, from Kuriko&apos;s home page or by asking Claude. Its versions, records and sharing stay as they are.
      </p>
      {error && (
        <p role="alert" className="mt-2 text-sm text-destructive">
          {error}
        </p>
      )}
      <div className="mt-3 flex gap-2">
        {busy ? (
          <span className={buttonClass("outline", "sm", "opacity-60")}>Archiving…</span>
        ) : asking ? (
          <>
            <button type="button" onClick={archive} className={buttonClass("primary", "sm", "bg-destructive hover:bg-destructive/90")}>
              Archive {view.name}
            </button>
            <button type="button" onClick={() => setAsking(false)} className={buttonClass("ghost", "sm")}>
              Cancel
            </button>
          </>
        ) : (
          <button type="button" onClick={() => setAsking(true)} className={buttonClass("outline", "sm", "text-destructive")}>
            Archive…
          </button>
        )}
      </div>
    </div>
  );
}
