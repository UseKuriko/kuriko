import type { ComponentType, ReactNode } from "react";
import type { Principal } from "@kuriko/access";
import { AppHeader } from "@/components/app-header.tsx";
import { KURIKO_COLORS, WriteOn } from "@/components/brand.tsx";
import { AppSquare, BarChart, CircleCheck, Database, House, Inbox, KeyRound, ScrollText, Settings, ShieldCheck, Users, buttonClass, cx } from "@/components/ui.tsx";
import { ADMIN_PAGES, type AdminPath } from "@/lib/admin-pages.ts";
import { describeVersion } from "@/lib/version.ts";
import { shownVersion } from "@/lib/shown-version.ts";
import { DropCheck } from "./drop-check.tsx";

/**
 * The frame of every admin page. Links are plain <a>, never Next's <Link>: each admin page load must
 * be a full page load that goes through its own SSO check, so nothing is prefetched or swapped in.
 */
export function AdminShell({ p, active, title, intro, children }: { p: Principal; active: AdminPath; title: string; intro: ReactNode; children: ReactNode }) {
  return (
    <div className="relative flex flex-1 flex-col">
      <AppHeader p={p} inAdmin />
      <DropCheck />
      <div className="mx-auto flex w-full max-w-7xl flex-1 gap-10 px-6">
        {/* Below the top bar, and stays in view while the page scrolls. */}
        <aside className="sticky top-14 hidden max-h-[calc(100vh-3.5rem)] w-52 shrink-0 flex-col self-start overflow-y-auto py-8 md:flex">
          <nav aria-label="Admin" className="flex flex-col gap-0.5">
            {groups().map(({ group, pages }) => (
              <div key={group ?? "top"} className={cx(group && "mt-5")}>
                {group && <p className="mb-1.5 px-2.5 text-[11px] font-medium tracking-wide text-muted-foreground/70 uppercase">{group}</p>}
                {pages.map((page) => {
                  const Icon = ICONS[page.path];
                  const here = page.path === active;
                  return (
                    <a
                      key={page.path}
                      href={page.path}
                      aria-current={here ? "page" : undefined}
                      className={cx(
                        "flex h-9 items-center gap-2.5 rounded-md px-2.5 text-sm transition-colors",
                        here ? "bg-muted font-medium text-foreground" : "text-muted-foreground hover:bg-muted/60 hover:text-foreground",
                      )}
                    >
                      <Icon className="size-4 shrink-0" />
                      <span className="truncate">{page.title}</span>
                    </a>
                  );
                })}
              </div>
            ))}
          </nav>
          <Assurance className="mt-8 border-t px-2.5 pt-5" />
        </aside>

        <main className="min-w-0 flex-1 pb-24">
          {/* Phones: the same pages, as a row. */}
          <nav aria-label="Admin" className="-mx-6 flex gap-1 overflow-x-auto border-b px-4 py-2 md:hidden">
            {ADMIN_PAGES.map((page) => (
              <a
                key={page.path}
                href={page.path}
                aria-current={page.path === active ? "page" : undefined}
                className={cx("shrink-0 rounded-md px-2.5 py-1.5 text-sm", page.path === active ? "bg-muted font-medium text-foreground" : "text-muted-foreground")}
              >
                {page.title}
              </a>
            ))}
          </nav>
          <header className="mt-10">
            <WriteOn className="text-3xl">{title}</WriteOn>
            <div className="mt-2 max-w-2xl text-sm leading-relaxed text-pretty text-muted-foreground">{intro}</div>
          </header>
          <div className="mt-8">{children}</div>
          <Assurance className="mt-16 md:hidden" />
        </main>
      </div>
    </div>
  );
}

const ICONS: Record<AdminPath, ComponentType<{ className?: string }>> = {
  "/admin": House,
  "/admin/people": Users,
  "/admin/access": KeyRound,
  "/admin/data": Database,
  "/admin/requests": Inbox,
  "/admin/tools": AppSquare,
  "/admin/reviews": CircleCheck,
  "/admin/analytics": BarChart,
  "/admin/install": Settings,
  "/admin/usage-report": ScrollText,
};

/** The admin pages in their groups, in order. */
function groups() {
  const out: { group: string | null; pages: (typeof ADMIN_PAGES)[number][] }[] = [];
  for (const page of ADMIN_PAGES) {
    const last = out.at(-1);
    if (last && last.group === page.group) last.pages.push(page);
    else out.push({ group: page.group, pages: [page] });
  }
  return out;
}

/** That admin pages only read, and that this one checked who you are. */
function Assurance({ className }: { className?: string }) {
  const v = describeVersion(shownVersion());
  return (
    <div className={cx("text-xs text-muted-foreground", className)}>
      <p className="flex items-center gap-1.5 font-medium text-foreground">
        <ShieldCheck className="size-3.5 shrink-0 text-emerald-500" />
        Read-only
      </p>
      <p className="mt-1 leading-5 text-pretty">
        Access changes in policy.yaml, with <code className="font-mono text-[11px]">kuriko policy apply</code>. Your SSO was checked just now.
      </p>
      <p className="mt-3 text-muted-foreground/70" title={`Kuriko ${v.label}`}>
        Kuriko {shortVersion(v)}
      </p>
    </div>
  );
}

/** The version in a few characters, for the sidebar's foot; the full wording shows on hover. */
const shortVersion = (v: ReturnType<typeof describeVersion>) =>
  v.kind === "unknown" ? "version unknown" : v.kind === "development" ? `dev · ${v.version!.replace(/-dirty-.*$/, "").slice(0, 7)}` : v.version!;

/** When a check comes back unusable: ask, rather than send anyone through the IdP in a loop. */
export function AdminRetry({ retry }: { retry: string }) {
  return (
    <main className="flex flex-1 items-center justify-center px-6 py-16">
      <div className="w-full max-w-sm">
        <h1 className="text-2xl font-semibold tracking-tight">Check your admin access again</h1>
        <p className="mt-3 text-sm leading-relaxed text-muted-foreground">
          Each admin page checks your access with your company&apos;s sign-in when it opens. That check has already been used or has run out, so this page can&apos;t show yet.
        </p>
        <a href={retry} className={buttonClass("primary", "md", "mt-6")}>
          Check again
        </a>
      </div>
    </main>
  );
}

/** A heading for a block within an admin page. */
export function Section({ title, detail, children, className }: { title: string; detail?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={cx("mt-12 first:mt-0", className)}>
      <div className="flex flex-wrap items-baseline justify-between gap-2 border-b pb-3">
        <h2 className="text-lg font-semibold tracking-tight">{title}</h2>
        {detail && <p className="text-sm text-muted-foreground">{detail}</p>}
      </div>
      <div className="mt-4">{children}</div>
    </section>
  );
}

export function Panel({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cx("rounded-xl border bg-card p-4 text-card-foreground", className)}>{children}</div>;
}

export function Stat({ label, value, note }: { label: string; value: ReactNode; note?: ReactNode }) {
  return (
    <Panel>
      <p className="text-xs text-muted-foreground">{label}</p>
      <p className="mt-2 text-2xl font-semibold tracking-tight tabular-nums">{value}</p>
      {note && <p className="mt-1 text-xs text-muted-foreground">{note}</p>}
    </Panel>
  );
}

/** A table that scrolls sideways on its own on a narrow screen, never the page. */
export function Table({ head, children }: { head: string[]; children: ReactNode }) {
  return (
    <div className="overflow-x-auto rounded-xl border">
      <table className="w-full text-left text-sm">
        <thead className="border-b bg-muted/40 text-xs text-muted-foreground">
          <tr>
            {head.map((h) => (
              <th key={h} scope="col" className="px-4 py-2.5 font-medium whitespace-nowrap">
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y">{children}</tbody>
      </table>
    </div>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <p className="rounded-xl border border-dashed px-6 py-8 text-center text-sm text-muted-foreground">{children}</p>;
}

const fmt = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", timeZone: "UTC" });
/** Times in UTC, said so: the server can't know the viewer's zone, and the audit log is in UTC. */
export const when = (d: Date | string) => `${fmt.format(new Date(d))} UTC`;

// Status colours, kept for these three states only, and always beside their word.
export const STATES = [
  { key: "allowed", label: "Allowed", color: "#0ca30c" },
  { key: "masked", label: "Masked", color: "#fab219" },
  { key: "denied", label: "Refused", color: "#d03b3b" },
] as const;

export function Result({ result, dot = true }: { result: "allowed" | "masked" | "denied"; dot?: boolean }) {
  const s = STATES.find((x) => x.key === result)!;
  return (
    <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
      {dot && <span aria-hidden className="size-2 rounded-full" style={{ background: s.color }} />}
      {s.label}
    </span>
  );
}


const ROLE_COLORS = { Admin: KURIKO_COLORS.circle, Builder: KURIKO_COLORS.square, Viewer: KURIKO_COLORS.triangle } as const;

export function RoleBadge({ role }: { role: Principal["role"] }) {
  return (
    <span className="inline-flex items-center gap-1.5 rounded-sm border px-2 py-0.5 text-xs font-medium whitespace-nowrap text-foreground">
      <span aria-hidden className="size-1.5 rounded-full" style={{ background: ROLE_COLORS[role] }} />
      {role}
    </span>
  );
}
