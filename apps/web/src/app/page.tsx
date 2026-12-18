import type { CSSProperties, ReactNode } from "react";
import { redirect } from "next/navigation";
import { SUPPORTED_CLIENTS, canBuild, canBuildTool, dataAccess, toolRole, type Principal, type SourceAccess } from "@kuriko/access";
import { homeUsage, listConnectors, myConnections, people, pictures, waitingPreviews, withDirectoryTeams } from "@kuriko/db/client";
import type { Connector, MyConnection } from "@kuriko/db/client";
import { archivedTools, currentPrincipal, db, myPicture, visibleTools } from "@/lib/principal.ts";
import { Face } from "@/components/face.tsx";
import { RestoreTool } from "@/components/restore-tool.tsx";
import { DataAccess } from "@/components/data-access.tsx";
import { env } from "@/lib/env.ts";
import { KURIKO_COLORS, KurikoMark, ScribbleUnderline } from "@/components/brand.tsx";
import { SourceMark } from "@/components/source-mark.tsx";
import { ToolList, type ToolItem } from "@/components/tool-list.tsx";
import { ago } from "@/lib/ago.ts";
import { analyticsOn } from "@/lib/analytics.ts";
import { teamLabel } from "@/lib/usage.ts";
import { BuildWith } from "@/components/build-with.tsx";
import { getPool } from "@/lib/auth.ts";
import { allowedClients } from "@/lib/mcp-clients.ts";
import { refreshTeams } from "@/lib/teams.ts";
import { ChevronRight, Terminal } from "@/components/ui.tsx";
import { AppHeader as Header } from "@/components/app-header.tsx";

export const dynamic = "force-dynamic";

const rise = (d: string) => ({ "--d": d }) as CSSProperties;

export default async function Home() {
  const signedIn = await currentPrincipal();
  if (!signedIn) redirect("/sign-in");
  // Teams due a fresh read first, so a tool just shared with one of theirs is here (lib/teams.ts).
  await refreshTeams(db());
  const p = await withDirectoryTeams(db(), signedIn);
  const [tools, archived, connectors, connections, analytics, picture] = await Promise.all([visibleTools(p), archivedTools(p), listConnectors(db()), myConnections(db(), p.email), analyticsOn(), myPicture(p)]);
  const owners = [...new Set(tools.map((t) => t.ownerEmail))];
  // Versions waiting for someone to publish them, on tools this person can publish.
  const publishable = tools.filter((t) => canBuildTool(p, t));
  const [names, faces, usage, waiting] = await Promise.all([
    people(db(), owners), pictures(db(), owners), homeUsage(db(), p.email, tools.map((t) => t.id)), waitingPreviews(db(), publishable.map((t) => t.id)),
  ]);
  const builder = canBuild(p);
  const first = p.name.split(" ")[0] || p.name;
  // Only the apps this install lets sign in (policy.yaml `clients`), in KNOWN_CLIENTS order.
  const allowed = builder ? new Set(await allowedClients(getPool())) : new Set<string>();
  const buildClients = SUPPORTED_CLIENTS.filter((c) => allowed.has(c.id)).map((c) => ({ id: c.id, name: c.name }));
  const sources = dataAccess(p);
  // What sharing alone would give them, without the Admin role: anything else, an admin sees only as one.
  const asSharedWith = { ...p, role: "Viewer" as const };
  const items: ToolItem[] = tools.map((t) => {
    const you = t.ownerEmail === p.email;
    const u = usage.get(t.id);
    return {
      id: t.id,
      name: t.name,
      summary: firstSentence(t.description),
      owner: { email: t.ownerEmail, name: names.find((x) => x.email.toLowerCase() === t.ownerEmail.toLowerCase())?.name || nameFrom(t.ownerEmail), image: faces.get(t.ownerEmail.toLowerCase()) ?? null, you },
      access: t.visibility === "org" ? "everyone" : t.shares.length ? "shared" : "private",
      adminOnly: !you && toolRole(asSharedWith, t) === null,
      published: !!t.liveUrl,
      // Every tool opens in Kuriko, on the app itself; owners and builders also get its deployments there.
      href: canBuildTool(p, t) || t.liveUrl ? `/tools/${t.id}` : null,
      people: analytics ? (u?.people ?? 0) : null,
      mine: u?.mine ? u.mine.toISOString() : null,
      createdAt: t.createdAt.toISOString(),
    };
  });

  return (
    <div className="relative flex flex-1 flex-col">
      <Header p={p} image={picture} />

      <main className="relative mx-auto w-full max-w-5xl flex-1 px-6 pb-24">
        <div aria-hidden className="kuriko-dots pointer-events-none absolute inset-x-0 -top-14 h-96 [mask-image:radial-gradient(ellipse_60%_60%_at_30%_20%,black,transparent)]" />

        <section className="relative pt-14 md:pt-20">
          <h1 className="kuriko-rise text-4xl leading-[1.1] font-semibold tracking-[-0.035em] text-balance md:text-5xl" style={rise("0ms")}>
            Hi{" "}
            {/* Their picture from sign-in, sat in the sentence; nothing if the IdP sends none. */}
            <Face image={picture} className="-mt-[0.15em] inline-block size-[0.9em] align-middle shadow-sm ring-2 ring-background" />
            {picture && " "}
            {first}.{" "}
            <span className="text-muted-foreground">{builder ? "What are we " : "Here's what you can "}</span>
            <span className="relative inline-block font-display text-[0.8em] font-normal tracking-normal">
              {builder ? "building?" : "use."}
              <ScribbleUnderline className="absolute -bottom-3 left-0 h-3.5 w-full" delay="0.6s" />
            </span>
          </h1>
          <div className="kuriko-rise mt-10" style={rise("120ms")}>
            <WhoYouAre p={p} sources={sources} connectors={connectors} connections={connections} />
          </div>
        </section>

        {waiting.length > 0 && (
          <section className="kuriko-rise relative mt-14" style={rise("200ms")} aria-label="Ready for you to review">
            <SectionTitle title="Ready for you to review" detail="New versions nobody has published yet" />
            <ul className="mt-4 divide-y overflow-hidden rounded-lg border bg-card">
              {waiting.map((w) => {
                const t = tools.find((x) => x.id === w.toolId)!;
                return (
                  <li key={w.deploymentId}>
                    <a href={`/tools/${t.id}?view=versions`} className="group flex items-center gap-3 px-4 py-3 transition-colors hover:bg-muted/40">
                      <span aria-hidden className="size-2 shrink-0 rounded-full bg-orange-500 ring-4 ring-orange-500/15" />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-sm">
                          <span className="font-medium">{t.name}</span>
                          {w.message && <span className="text-muted-foreground"> · {w.message}</span>}
                        </span>
                        <span className="block text-xs text-muted-foreground">
                          {w.by === p.email ? "You" : (names.find((x) => x.email.toLowerCase() === w.by.toLowerCase())?.name ?? nameFrom(w.by))} made it {ago(w.createdAt.toISOString(), Date.now())}
                          {w.fixes > 0 && ` · fixes ${w.fixes} ${w.fixes === 1 ? "request" : "requests"}`}
                        </span>
                      </span>
                      <span className="flex shrink-0 items-center gap-1 text-sm font-medium">
                        Review <ChevronRight className="size-4 transition-transform group-hover:translate-x-0.5" />
                      </span>
                    </a>
                  </li>
                );
              })}
            </ul>
          </section>
        )}

        <section className="kuriko-rise relative mt-14" style={rise("220ms")}>
          <SectionTitle title="Tools" detail={tools.length ? `${tools.length} you can open` : undefined} />
          {tools.length ? (
            <ToolList tools={items} now={Date.now()} />
          ) : builder ? (
            <EmptyTools builder />
          ) : (
            <p className="mt-4 rounded-lg border border-dashed px-6 py-8 text-center text-sm text-muted-foreground">When someone shares a tool with you, it shows up here.</p>
          )}
        </section>

        {archived.length > 0 && (
          <section className="kuriko-rise relative mt-14" style={rise("240ms")}>
            <SectionTitle title="Archived" detail="Nobody can open these until you restore them" />
            <ul className="mt-4 divide-y rounded-lg border">
              {archived.map((t) => (
                <li key={t.id} className="flex items-center justify-between gap-4 px-4 py-3">
                  <div className="min-w-0">
                    <p className="truncate text-sm font-medium">{t.name}</p>
                    <p className="truncate text-xs text-muted-foreground">{firstSentence(t.description)}</p>
                  </div>
                  <RestoreTool tool={t.id} />
                </li>
              ))}
            </ul>
          </section>
        )}

        {builder && (
          <section id="build" className="kuriko-rise relative mt-14 scroll-mt-20" style={rise("300ms")}>
            <BuildWith clients={buildClients} url={env.gatewayResource} />
          </section>
        )}

        <section id="data" className="kuriko-rise relative mt-14 scroll-mt-20" style={rise("380ms")}>
          <SectionTitle title="Your data access" detail="From your groups, set by your Kuriko admins" />
          <DataAccess sources={sources} connectors={connectors} connections={connections} tools={tools} />
        </section>
      </main>
    </div>
  );
}

/** "priya.shah@acme.com" as "Priya Shah", for someone who hasn't signed in yet. */
const nameFrom = (email: string) => email.split("@")[0]!.split(/[._-]+/).filter(Boolean).map((w) => w[0]!.toUpperCase() + w.slice(1)).join(" ");

/** A tool's description, cut to what it is: its first sentence (Claude's longer notes stay for Claude). */
function firstSentence(text: string) {
  const one = text.trim().split(/(?<=[.!?])\s+|\n/)[0] ?? "";
  return one.length > 140 ? `${one.slice(0, 139).trimEnd()}…` : one;
}

const ROLE_SAYS: Record<Principal["role"], string> = {
  Admin: "You run Kuriko here: people, access and reviews.",
  Builder: "You can build tools and share them.",
  Viewer: "You can use the tools shared with you.",
};

/** Role, groups and data, each its own piece: what you can do here, through what, with what. */
function WhoYouAre({ p, sources, connectors, connections }: { p: Principal; sources: SourceAccess[]; connectors: Connector[]; connections: MyConnection[] }) {
  // Groups as people know them: the identity-provider groups that give them access ("Sales team").
  const mine = new Set(p.idpGroups);
  const teams = [...new Set(p.groups.flatMap((g) => g.idpGroups.filter((i) => mine.has(i))))].map((g) => ({ id: g, label: teamLabel(g) }));
  const toConnect = sources.filter((s) => connectors.find((c) => c.id === s.connector)?.credentialMode === "delegated" && !connections.some((x) => x.connector === s.connector)).length;
  const writes = sources.filter((s) => s.access === "write").length;
  return (
    <dl className="grid overflow-hidden rounded-lg border bg-card text-card-foreground sm:grid-cols-[1fr_1fr_1.2fr]" data-testid="who-you-are">
      <Fact label="Your role">
        <div className="flex items-center gap-2">
          <RoleBadge role={p.role} />
        </div>
        <p className="mt-2 text-sm text-muted-foreground">{ROLE_SAYS[p.role]}</p>
      </Fact>
      <Fact label="Your groups">
        {teams.length ? (
          <ul className="flex flex-wrap gap-1.5">
            {teams.slice(0, 5).map((t) => (
              <li key={t.id} title={t.id} className="rounded-sm border bg-muted/50 px-1.5 py-0.5 text-xs font-medium">
                {t.label}
              </li>
            ))}
            {teams.length > 5 && <li className="px-1 py-0.5 text-xs text-muted-foreground">+{teams.length - 5} more</li>}
          </ul>
        ) : (
          <p className="text-sm text-muted-foreground">None that give access yet.</p>
        )}
        <p className="mt-2 text-sm text-muted-foreground">From your company sign-in.</p>
      </Fact>
      <Fact label="Your data">
        {sources.length ? (
          <a href="#data" className="group -m-1 flex items-center gap-3 rounded-md p-1 transition-colors hover:bg-muted/50">
            <span className="flex gap-1.5">
              {sources.slice(0, 5).map((s) => {
                const c = connectors.find((x) => x.id === s.connector);
                return (
                  <SourceMark
                    key={s.connector}
                    source={{ id: s.connector, name: c?.name ?? s.connector, kind: c?.kind ?? "", baseUrl: typeof c?.config.base_url === "string" ? c.config.base_url : undefined }}
                    className="size-8 rounded-md [&_svg]:size-4"
                  />
                );
              })}
            </span>
            <span className="min-w-0 flex-1 text-sm">
              <span className="font-medium">
                {sources.length} {sources.length === 1 ? "source" : "sources"}
              </span>
              <span className="block truncate text-muted-foreground">
                {[writes ? `${writes} you can change` : "Read only", toConnect ? `${toConnect} to connect` : null].filter(Boolean).join(" · ")}
              </span>
            </span>
            <ChevronRight className="size-4 shrink-0 text-muted-foreground transition-transform group-hover:translate-x-0.5" />
          </a>
        ) : (
          <p className="text-sm text-muted-foreground">None of your groups grant data yet.</p>
        )}
      </Fact>
    </dl>
  );
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="border-t p-4 first:border-t-0 sm:border-t-0 sm:border-l sm:first:border-l-0 sm:p-5">
      <dt className="mb-2.5 text-xs font-medium text-muted-foreground">{label}</dt>
      <dd>{children}</dd>
    </div>
  );
}

function RoleBadge({ role }: { role: Principal["role"] }) {
  const color = { Admin: KURIKO_COLORS.circle, Builder: KURIKO_COLORS.square, Viewer: KURIKO_COLORS.triangle }[role];
  return (
    <span className="inline-flex items-center gap-1.5 rounded-sm border px-2 py-0.5 text-xs font-medium text-foreground">
      <span aria-hidden className="size-1.5 rounded-full" style={{ background: color }} />
      <span data-testid="role">{role}</span>
    </span>
  );
}

function SectionTitle({ title, detail }: { title: string; detail?: string }) {
  return (
    <div className="flex flex-wrap items-baseline justify-between gap-2 border-b pb-3">
      <h2 className="text-lg font-semibold tracking-tight">{title}</h2>
      {detail && <p className="text-sm text-muted-foreground">{detail}</p>}
    </div>
  );
}

function EmptyTools({ builder }: { builder: boolean }) {
  return (
    <div className="mt-4 flex flex-col items-center rounded-lg border border-dashed px-6 py-12 text-center">
      <KurikoMark className="size-14 opacity-90" />
      <p className="mt-4 font-medium">No tools yet</p>
      <p className="mt-1 max-w-sm text-sm text-pretty text-muted-foreground">
        {builder
          ? "Build the first one with your AI app (below). It starts private to you; share it with everyone when it's ready."
          : "Tools you build show up here."}
      </p>
      {builder && (
        <a href="#build" className="mt-4 inline-flex items-center gap-1 text-sm font-medium">
          <Terminal className="size-4" /> Set up your AI app
        </a>
      )}
    </div>
  );
}
