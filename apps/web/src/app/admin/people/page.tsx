import type { Metadata } from "next";
import { resolvePrincipal } from "@kuriko/access";
import { adminPeople, loadPolicy } from "@kuriko/db/client";
import { AdminRetry, AdminShell, Empty, RoleBadge, Table, when } from "@/components/admin-shell.tsx";
import { requireAdmin } from "@/lib/admin.ts";
import { db } from "@/lib/principal.ts";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "People · Admin" };

type Search = Promise<Record<string, string | string[] | undefined>>;

export default async function AdminPeople({ searchParams }: { searchParams: Search }) {
  const gate = await requireAdmin("/admin/people", await searchParams);
  if (!gate.ok) return <AdminRetry retry={gate.retry} />;
  const [people, policy] = await Promise.all([adminPeople(db()), loadPolicy(db())]);
  const rows = people.map((u) => ({ ...u, p: resolvePrincipal(u, policy) }));
  const counts = { Admin: 0, Builder: 0, Viewer: 0 };
  for (const r of rows) counts[r.p.role]++;

  return (
    <AdminShell
      p={gate.p}
      active="/admin/people"
      title="People"
      intro={
        <>
          Everyone who has signed in to Kuriko, with the groups your identity provider sent at their last sign-in. Roles come from those groups (<code className="font-mono text-xs">roles:</code> in policy.yaml); there&apos;s no
          other way to be an admin. People who have never signed in aren&apos;t listed.
        </>
      }
    >
      <p className="mb-4 text-sm text-muted-foreground">
        {rows.length.toLocaleString()} {rows.length === 1 ? "person" : "people"} · {counts.Admin} admin{counts.Admin === 1 ? "" : "s"} · {counts.Builder} builder{counts.Builder === 1 ? "" : "s"} · {counts.Viewer} viewer{counts.Viewer === 1 ? "" : "s"}
      </p>
      {rows.length ? (
        <Table head={["Person", "Role", "Groups from SSO", "Data access", "Last sign-in"]}>
          {rows.map((r) => (
            <tr key={r.email} className="align-top">
              <td className="px-4 py-3">
                <p className="font-medium">{r.name}</p>
                <p className="text-xs text-muted-foreground">{r.email}</p>
              </td>
              <td className="px-4 py-3">
                <RoleBadge role={r.p.role} />
              </td>
              <td className="px-4 py-3">
                {r.idpGroups.length ? (
                  <ul className="flex max-w-xs flex-wrap gap-1">
                    {r.idpGroups.map((g) => (
                      <li key={g} className="rounded-sm border px-2 py-0.5 font-mono text-[11px] text-muted-foreground">
                        {g}
                      </li>
                    ))}
                  </ul>
                ) : (
                  <span className="text-muted-foreground">None</span>
                )}
              </td>
              <td className="px-4 py-3 whitespace-nowrap">
                <a className="underline-offset-4 hover:underline" href={`/admin/access?as=${encodeURIComponent(r.email)}`}>
                  {r.p.groups.length ? `${r.p.groups.length} access group${r.p.groups.length === 1 ? "" : "s"}` : "None"} →
                </a>
              </td>
              <td className="px-4 py-3 whitespace-nowrap text-muted-foreground">{when(r.lastSignIn)}</td>
            </tr>
          ))}
        </Table>
      ) : (
        <Empty>Nobody has signed in yet.</Empty>
      )}
    </AdminShell>
  );
}
