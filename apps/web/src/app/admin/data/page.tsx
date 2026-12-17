import type { Metadata } from "next";
import { groupName } from "@kuriko/access";
import { connectorUsage, listConnectors, loadPolicy, type Connector } from "@kuriko/db/client";
import { AdminRetry, AdminShell, Empty, Section, Table } from "@/components/admin-shell.tsx";
import { Badge } from "@/components/ui.tsx";
import { requireAdmin } from "@/lib/admin.ts";
import { db } from "@/lib/principal.ts";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Data sources · Admin" };

type Search = Promise<Record<string, string | string[] | undefined>>;

const KIND: Record<string, string> = { postgres: "Postgres", bigquery: "BigQuery", snowflake: "Snowflake", api: "API" };

/** How Kuriko signs in to a source. Only ever the secret's name: its value never reaches this app. */
function credentials(c: Connector) {
  if (c.credentialMode === "identity") return "Kuriko's own cloud identity, no secret";
  if (c.credentialMode === "delegated") return "Each person's own account";
  return c.secretRef ? `Shared, secret ${c.secretRef.split("/").pop()}` : "Shared";
}

export default async function AdminData({ searchParams }: { searchParams: Search }) {
  const gate = await requireAdmin("/admin/data", await searchParams);
  if (!gate.ok) return <AdminRetry retry={gate.retry} />;
  const [connectors, usage, policy] = await Promise.all([listConnectors(db()), connectorUsage(db()), loadPolicy(db())]);
  const grantedTo = (id: string) => [...new Set(policy.groups.filter((g) => g.grants.some((x) => x.connector === id)).flatMap((g) => g.idpGroups.map(groupName)))];

  return (
    <AdminShell
      p={gate.p}
      active="/admin/data"
      title="Data sources"
      intro="The company data tools can use, as listed in policy.yaml. Credentials stay in your cloud's secret manager and only the gateway can read them; this page shows only their names."
    >
      <Section title="Sources" detail={`${connectors.length} in policy.yaml`}>
        {connectors.length ? (
          <Table head={["Source", "Kind", "Credentials", "Granted to", "Tools", "People connected"]}>
            {connectors.map((c) => {
              const groups = grantedTo(c.id);
              const u = usage[c.id] ?? { tools: 0, connected: 0 };
              return (
                <tr key={c.id} className="align-top">
                  <td className="px-4 py-3">
                    <p className="font-medium">{c.name}</p>
                    <p className="font-mono text-xs text-muted-foreground">{c.id}</p>
                  </td>
                  <td className="px-4 py-3">
                    <Badge tone="outline">{KIND[c.kind] ?? c.kind}</Badge>
                  </td>
                  <td className="px-4 py-3 text-muted-foreground">{credentials(c)}</td>
                  <td className="px-4 py-3">
                    {groups.length ? (
                      <ul className="flex max-w-xs flex-wrap gap-1">
                        {groups.map((g) => (
                          <li key={g} className="rounded-sm border px-2 py-0.5 font-mono text-[11px] text-muted-foreground">
                            {g}
                          </li>
                        ))}
                      </ul>
                    ) : (
                      <span className="text-muted-foreground">Nobody yet</span>
                    )}
                  </td>
                  <td className="px-4 py-3 tabular-nums">{u.tools}</td>
                  <td className="px-4 py-3 tabular-nums">{c.credentialMode === "delegated" ? u.connected : <span className="text-muted-foreground">n/a</span>}</td>
                </tr>
              );
            })}
          </Table>
        ) : (
          <Empty>No data sources yet. Add them under connectors: in policy.yaml and run kuriko policy apply.</Empty>
        )}
        <p className="mt-3 text-xs text-muted-foreground">
          Kuriko doesn&apos;t test sources from here: that needs their credentials, which this page never has. A wrong table or secret shows up as an error the first time a tool uses it, and in the audit log.
        </p>
      </Section>
    </AdminShell>
  );
}
