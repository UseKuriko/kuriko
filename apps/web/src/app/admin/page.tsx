import type { Metadata } from "next";
import { adminCounts, dataDecisionsByDay, recentAudit, type DayOfDecisions } from "@kuriko/db/client";
import type { ReactNode } from "react";
import { AdminRetry, AdminShell, Empty, Result, STATES, Stat, Table } from "@/components/admin-shell.tsx";
import { ArrowRight, Ban, Check, EyeOff, Fingerprint, KeyRound, Layers, ShieldCheck, cx } from "@/components/ui.tsx";
import { requireAdmin } from "@/lib/admin.ts";
import { db } from "@/lib/principal.ts";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Admin" };

type Search = Promise<Record<string, string | string[] | undefined>>;

export default async function AdminOverview({ searchParams }: { searchParams: Search }) {
  const gate = await requireAdmin("/admin", await searchParams);
  if (!gate.ok) return <AdminRetry retry={gate.retry} />;
  const [counts, days, audit] = await Promise.all([adminCounts(db()), dataDecisionsByDay(db(), 14), recentAudit(db(), 20)]);
  const total = days.reduce((n, d) => n + d.allowed + d.masked + d.denied, 0);
  const refused = days.reduce((n, d) => n + d.denied, 0);
  const masked = days.reduce((n, d) => n + d.masked, 0);

  return (
    <AdminShell p={gate.p} active="/admin" title="Admin" intro="What's happening in this install: who signs in, what's built, and every data request the gateway allowed, masked or refused.">
      <HowItWorks />

      <div className="mt-6 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Stat label="Signed in, last 30 days" value={counts.signedIn30d.toLocaleString()} note={`of ${counts.people.toLocaleString()} who have ever signed in`} />
        <Stat label="Tools" value={counts.tools.toLocaleString()} note={`${counts.live} live · ${counts.shared} shared with everyone`} />
        <Stat label="Versions, last 30 days" value={counts.deploys30d.toLocaleString()} />
        <Stat label="Data requests, 14 days" value={total.toLocaleString()} note={`${masked.toLocaleString()} masked · ${refused.toLocaleString()} refused`} />
      </div>

      <div className="mt-8 grid gap-8">
        <div>
          <h2 className="mb-3 text-sm font-medium">
            Data requests per day <span className="font-normal text-muted-foreground">· last 14 days, from tools and from Claude</span>
          </h2>
          {total ? <DecisionsChart days={days} /> : <Empty>No data has been requested in the last 14 days.</Empty>}
        </div>
        <div>
          <h2 className="mb-3 text-sm font-medium">
            Latest decisions <span className="font-normal text-muted-foreground">· times in UTC</span>
          </h2>
          {audit.length ? (
            // One line per decision, columns lined up (Vercel's log style); scrolls sideways on a phone.
            <div className="overflow-x-auto rounded-xl border">
              <table className="w-full min-w-[720px] text-left text-xs">
                <thead className="border-b bg-muted/40 text-muted-foreground">
                  <tr>
                    <th scope="col" className="w-36 py-2 pr-3 pl-4 font-medium">Time</th>
                    <th scope="col" className="w-28 px-3 py-2 font-medium">Result</th>
                    <th scope="col" className="px-3 py-2 font-medium">Who</th>
                    <th scope="col" className="px-3 py-2 font-medium">Action</th>
                    <th scope="col" className="py-2 pr-4 pl-3 font-medium">Detail</th>
                  </tr>
                </thead>
                <tbody className="divide-y">
                  {audit.map((e, i) => (
                    <tr key={i} className="transition-colors hover:bg-muted/40">
                      <td className="py-2.5 pr-3 pl-4 font-mono whitespace-nowrap text-muted-foreground tabular-nums">{stamp(e.at)}</td>
                      <td className="px-3 py-2.5 whitespace-nowrap">
                        <span className="flex items-center gap-2">
                          <DecisionIcon result={e.result} />
                          <Result result={e.result} dot={false} />
                        </span>
                      </td>
                      <td className="px-3 py-2.5 whitespace-nowrap">{e.actor}</td>
                      <td className="max-w-64 px-3 py-2.5">
                        <span className="block truncate" title={`${e.action} ${e.target}`}>
                          <span className="font-mono">{e.action}</span>
                          {e.target && e.target !== "-" && <span className="text-muted-foreground"> {e.target}</span>}
                        </span>
                      </td>
                      <td className="max-w-72 py-2.5 pr-4 pl-3 text-muted-foreground">
                        <span className="block truncate" title={e.detail ?? undefined}>
                          {e.detail || "—"}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <Empty>Nothing in the audit log yet.</Empty>
          )}
        </div>
      </div>
    </AdminShell>
  );
}

const stampFmt = new Intl.DateTimeFormat("en-GB", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false, timeZone: "UTC" });
/** A log-style time, in UTC like the rest of the audit log: 12 Nov 17:34:05. */
const stamp = (d: Date | string) => stampFmt.format(new Date(d)).replace(",", "");

const dayLabel = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });

/** Stacked columns, one per day, with a hover tooltip per day and the same numbers as a table. */
function DecisionsChart({ days }: { days: DayOfDecisions[] }) {
  const max = Math.max(1, ...days.map((d) => d.allowed + d.masked + d.denied));
  return (
    <div className="rounded-xl border p-4 sm:p-5">
      <ul className="flex flex-wrap gap-4 text-xs text-muted-foreground" aria-label="Legend">
        {STATES.map((s) => (
          <li key={s.key} className="flex items-center gap-1.5">
            <span aria-hidden className="size-2.5 rounded-sm" style={{ background: s.color }} />
            {s.label}
          </li>
        ))}
      </ul>
      <div className="mt-4 flex gap-3">
        <div className="flex h-40 flex-col justify-between text-right text-[10px] text-muted-foreground tabular-nums" aria-hidden>
          <span>{max.toLocaleString()}</span>
          <span>0</span>
        </div>
        <div className="relative flex h-40 flex-1 items-end gap-0.5 border-b sm:gap-1" role="img" aria-label="Data requests per day, allowed, masked and refused. The same numbers are in the table below.">
          {days.map((d) => {
            const n = d.allowed + d.masked + d.denied;
            const parts = STATES.map((s) => ({ ...s, v: d[s.key] })).filter((s) => s.v > 0);
            return (
              <div key={d.day} tabIndex={0} className="group relative flex h-full flex-1 flex-col justify-end outline-none">
                {/* Top of the stack first; 2px gaps between segments, the top end rounded. */}
                <div className="flex flex-col-reverse gap-0.5" style={{ height: `${(n / max) * 100}%` }}>
                  {parts.map((s, i) => (
                    <div key={s.key} className={i === parts.length - 1 ? "rounded-t-[4px]" : ""} style={{ background: s.color, flexGrow: s.v, minHeight: 2 }} />
                  ))}
                </div>
                <div className="pointer-events-none absolute bottom-full left-1/2 z-10 mb-2 hidden w-36 -translate-x-1/2 rounded-lg border bg-card p-2.5 text-xs text-card-foreground shadow-md group-hover:block group-focus:block">
                  <p className="font-medium">{dayLabel(d.day)}</p>
                  {STATES.map((s) => (
                    <p key={s.key} className="mt-1 flex items-center justify-between gap-2">
                      <span className="flex items-center gap-1.5">
                        <span aria-hidden className="size-2 rounded-full" style={{ background: s.color }} />
                        {s.label}
                      </span>
                      <span className="tabular-nums">{d[s.key].toLocaleString()}</span>
                    </p>
                  ))}
                </div>
              </div>
            );
          })}
        </div>
      </div>
      <div className="mt-2 flex justify-between pl-8 text-[10px] text-muted-foreground">
        <span>{dayLabel(days[0]!.day)}</span>
        <span>{dayLabel(days[days.length - 1]!.day)}</span>
      </div>
      <details className="mt-4 text-sm">
        <summary className="cursor-pointer text-xs text-muted-foreground">Show as a table</summary>
        <div className="mt-3">
          <Table head={["Day", "Allowed", "Masked", "Refused"]}>
            {days.map((d) => (
              <tr key={d.day}>
                <td className="px-4 py-2">{dayLabel(d.day)}</td>
                <td className="px-4 py-2 tabular-nums">{d.allowed.toLocaleString()}</td>
                <td className="px-4 py-2 tabular-nums">{d.masked.toLocaleString()}</td>
                <td className="px-4 py-2 tabular-nums">{d.denied.toLocaleString()}</td>
              </tr>
            ))}
          </Table>
        </div>
      </details>
    </div>
  );
}

/** The whole access model in one row: what every data request goes through. */
function HowItWorks() {
  return (
    <div className="rounded-xl bg-foreground p-5 text-background shadow-lg sm:p-6">
      <p className="text-xs font-medium tracking-wider text-background/60 uppercase">How a data request is decided</p>
      <div className="mt-4 flex flex-col gap-3 md:flex-row md:items-stretch">
        <Step icon={<Layers className="size-4" />} title="Any tool" body="Built in Claude Code or the like. Holds no credentials." />
        <ArrowRight className="hidden size-4 shrink-0 self-center text-background/50 md:block" />
        <Step icon={<Fingerprint className="size-4" />} title="SSO sign-in" body="Who is asking, and their groups from your identity provider." />
        <ArrowRight className="hidden size-4 shrink-0 self-center text-background/50 md:block" />
        <Step icon={<ShieldCheck className="size-4" />} title="Kuriko's gateway" body="Maps groups to data from policy.yaml. Masks, limits rows, refuses." highlight />
        <ArrowRight className="hidden size-4 shrink-0 self-center text-background/50 md:block" />
        <Step icon={<KeyRound className="size-4" />} title="Data source" body="Credentials in your cloud's secret manager. Only the gateway reads them." />
      </div>
    </div>
  );
}

function Step({ icon, title, body, highlight }: { icon: ReactNode; title: string; body: string; highlight?: boolean }) {
  return (
    <div className={cx("flex-1 rounded-lg border border-background/20 p-3.5 md:min-w-0", highlight && "border-background bg-background text-foreground shadow-lg")}>
      <div className="flex items-center gap-2 text-sm font-medium">
        <span className={highlight ? "text-foreground/60" : "text-background/60"}>{icon}</span> {title}
      </div>
      <p className={cx("mt-1.5 text-xs leading-relaxed", highlight ? "text-foreground/70" : "text-background/60")}>{body}</p>
    </div>
  );
}

function DecisionIcon({ result }: { result: "allowed" | "masked" | "denied" }) {
  const Icon = result === "allowed" ? Check : result === "masked" ? EyeOff : Ban;
  const tone = { allowed: "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400", masked: "bg-amber-500/15 text-amber-600 dark:text-amber-400", denied: "bg-red-500/15 text-red-600 dark:text-red-400" }[result];
  return (
    <span aria-hidden className={cx("flex size-5 shrink-0 items-center justify-center rounded-full", tone)}>
      <Icon className="size-3" />
    </span>
  );
}
