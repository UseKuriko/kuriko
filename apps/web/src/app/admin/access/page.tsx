import type { Metadata } from "next";
import { EVERYONE, canSee, describeRule, groupName, resolvePrincipal, type AccessGroup, type Grant } from "@kuriko/access";
import { adminPeople, listConnectors, listTools, loadPolicy } from "@kuriko/db/client";
import { AdminRetry, AdminShell, Empty, Panel, RoleBadge, Section, Table } from "@/components/admin-shell.tsx";
import { Badge, Database, EyeOff, cx } from "@/components/ui.tsx";
import { GroupsFlow } from "@/components/groups-flow.tsx";
import { ViewAsPicker } from "@/components/view-as-picker.tsx";
import { requireAdmin } from "@/lib/admin.ts";
import { db } from "@/lib/principal.ts";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Access · Admin" };

type Search = Promise<Record<string, string | string[] | undefined>>;

export default async function AdminAccess({ searchParams }: { searchParams: Search }) {
  const q = await searchParams;
  const gate = await requireAdmin("/admin/access", q);
  if (!gate.ok) return <AdminRetry retry={gate.retry} />;
  const [people, policy, tools, connectors] = await Promise.all([adminPeople(db()), loadPolicy(db()), listTools(db()), listConnectors(db())]);

  // Members are people who have signed in with a group that links to it (everyone, for EVERYONE).
  const members = (g: AccessGroup) => people.filter((u) => g.idpGroups.some((x) => x === EVERYONE || u.idpGroups.includes(x))).length;

  // "View as": exactly what Kuriko's policy gives this person, from the groups of their last sign-in.
  const asEmail = typeof q.as === "string" ? q.as.toLowerCase() : null;
  const person = asEmail ? people.find((u) => u.email.toLowerCase() === asEmail) : undefined;
  const as = person ? resolvePrincipal(person, policy) : null;
  const lit = as ? new Set(as.groups.map((g) => g.id)) : null;
  const opens = as ? tools.filter((t) => canSee(as, t)) : [];
  const reached = as ? new Set(as.groups.flatMap((g) => g.grants.map((x) => x.connector))).size : 0;

  return (
    <AdminShell
      p={gate.p}
      active="/admin/access"
      title="Access"
      intro={
        <>
          Access follows groups from your identity provider, never a single tool or person. Each access group lets some groups use some data. A tool only gets data its user is granted <em>and</em> it declared.
        </>
      }
    >
      <div>
        <p className="mb-2 text-xs font-medium tracking-wider text-muted-foreground uppercase">View as</p>
        <ViewAsPicker people={people.map((u) => ({ name: u.name, email: u.email }))} current={person?.email ?? null} />
        {asEmail && !person && <p className="mt-3 text-sm text-muted-foreground">Nobody with that email has signed in.</p>}
      </div>

      <div className="mt-6 grid gap-4">
        <Panel>
          {as && person ? (
            <div className="text-sm" data-testid="view-as">
              <div className="flex items-center gap-3">
                <Avatar initials={initials(person.name)} />
                <div className="min-w-0 leading-tight">
                  <p className="truncate font-medium">{person.name}</p>
                  <p className="truncate text-xs text-muted-foreground">{person.email}</p>
                </div>
              </div>
              <div className="mt-3">
                <RoleBadge role={as.role} />
              </div>
              <p className="mt-4 text-xs leading-relaxed text-muted-foreground">
                Anything {person.name.split(" ")[0] || "they"} {as.role === "Viewer" ? "uses" : "uses or builds"} can reach {reached} of {connectors.length} data source{connectors.length === 1 ? "" : "s"}, through{" "}
                {as.groups.length} access group{as.groups.length === 1 ? "" : "s"}. The rest stay locked, whatever a tool asks for. They can open {opens.length} tool{opens.length === 1 ? "" : "s"}.
              </p>
              <p className="mt-4 text-xs text-muted-foreground">Groups at their last sign-in</p>
              <ul className="mt-1.5 flex flex-wrap gap-1">
                {person.idpGroups.length ? (
                  person.idpGroups.map((g) => (
                    <li key={g} className="rounded-sm border px-2 py-0.5 font-mono text-[11px]">
                      {g}
                    </li>
                  ))
                ) : (
                  <li className="text-xs">None</li>
                )}
              </ul>
            </div>
          ) : (
            <div className="text-sm">
              <p className="font-medium">Every access group</p>
              <p className="mt-2 text-xs leading-relaxed text-muted-foreground">
                Pick someone to light up only what their groups reach. It&apos;s worked out the same way the gateway decides, from the groups they had at their last sign-in.
              </p>
              <dl className="mt-4 space-y-2 text-xs">
                <div className="flex justify-between gap-2">
                  <dt className="text-muted-foreground">Groups from SSO</dt>
                  <dd className="tabular-nums">{new Set(policy.groups.flatMap((g) => g.idpGroups)).size}</dd>
                </div>
                <div className="flex justify-between gap-2">
                  <dt className="text-muted-foreground">Access groups</dt>
                  <dd className="tabular-nums">{policy.groups.length}</dd>
                </div>
                <div className="flex justify-between gap-2">
                  <dt className="text-muted-foreground">Data sources</dt>
                  <dd className="tabular-nums">{connectors.length}</dd>
                </div>
              </dl>
            </div>
          )}
        </Panel>
        <GroupsFlow groups={policy.groups} connectors={connectors} as={as && person ? { ...as, idpGroups: person.idpGroups } : null} />
      </div>

      <Section title="Access groups" detail={`${policy.groups.length} in policy.yaml`} className="mt-12">
        {policy.groups.length ? (
          <ul className="grid gap-3 md:grid-cols-2">
            {policy.groups.map((g) => (
              <li key={g.id} className={cx(lit && !lit.has(g.id) && "opacity-40")} data-lit={lit ? String(lit.has(g.id)) : undefined}>
                <Panel className={cx("h-full", lit?.has(g.id) && "border-foreground/40")}>
                  <div className="flex flex-wrap items-baseline justify-between gap-2">
                    <p className="font-mono text-xs text-muted-foreground">{g.name}</p>
                    <p className="text-xs text-muted-foreground">
                      {members(g)} {members(g) === 1 ? "person" : "people"}
                    </p>
                  </div>
                  <p className="mt-2 text-sm">
                    <span className="text-muted-foreground">From </span>
                    {g.idpGroups.map((x, i) => (
                      <span key={x}>
                        {i > 0 && <span className="text-muted-foreground">, </span>}
                        <code className="font-mono text-xs">{groupName(x)}</code>
                      </span>
                    ))}
                  </p>
                  <ul className="mt-3 space-y-2">
                    {g.grants.map((gr, i) => (
                      <GrantLine key={i} grant={gr} />
                    ))}
                  </ul>
                </Panel>
              </li>
            ))}
          </ul>
        ) : (
          <Empty>No access groups yet. Add some under access: in policy.yaml and run kuriko policy apply.</Empty>
        )}
      </Section>

      <Section title="Roles" detail="Who may build, and who's an admin">
        {policy.roleRules.length ? (
          <Table head={["Group from SSO", "Role", "People"]}>
            {policy.roleRules.map((r) => (
              <tr key={r.idpGroup}>
                <td className="px-4 py-2.5 font-mono text-xs">{r.idpGroup}</td>
                <td className="px-4 py-2.5">
                  <RoleBadge role={r.role} />
                </td>
                <td className="px-4 py-2.5 text-muted-foreground">{people.filter((u) => u.idpGroups.includes(r.idpGroup)).length}</td>
              </tr>
            ))}
          </Table>
        ) : (
          <Empty>No roles yet: everyone is a Viewer.</Empty>
        )}
        <p className="mt-3 text-xs text-muted-foreground">Anyone in none of these groups is a Viewer: they use tools shared with them, and can&apos;t build.</p>
      </Section>
    </AdminShell>
  );
}

function GrantLine({ grant }: { grant: Grant }) {
  return (
    <li className="flex flex-wrap items-center gap-2 text-sm">
      <Database className="size-3.5 text-muted-foreground" />
      <span className="font-medium">{grant.connector}</span>
      <span className="text-muted-foreground">/ {grant.resources.map((r) => (r === "*" ? "every table" : r)).join(", ")}</span>
      <Badge tone={grant.access === "write" ? "amber" : "outline"}>{grant.access}</Badge>
      {grant.mask?.length ? (
        <Badge tone="muted">
          <EyeOff className="size-3" />
          masked: {grant.mask.join(", ")}
        </Badge>
      ) : null}
      {grant.rows ? <Badge tone="muted">rows where {describeRule(grant.rows)}</Badge> : null}
    </li>
  );
}

const initials = (name: string) =>
  name
    .split(" ")
    .map((w) => w[0])
    .filter(Boolean)
    .slice(0, 2)
    .join("")
    .toUpperCase() || "?";

function Avatar({ initials }: { initials: string }) {
  return (
    <span aria-hidden className="flex size-9 shrink-0 items-center justify-center rounded-full bg-muted text-xs font-semibold">
      {initials}
    </span>
  );
}
