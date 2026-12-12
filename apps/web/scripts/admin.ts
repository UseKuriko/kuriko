// Admin tasks `kuriko install` runs inside the cloud, as the web app's own identity, through the
// migrate job (`gcloud run jobs execute kuriko-migrate --args=scripts/admin.ts,<task>,...`).
// Running here means no database password or proxy on the admin's machine, and the group check
// tests exactly what sign-in will do.
//
//   check-groups <email> <group-email>...   exit 0 if <email> is in the first group, 3 if not, 1 on error
//   role-rules <group-email>=<Role>...      add or update role rules
//   policy-plan <policy>                    what applying a policy would change (CLIs before 0.18; now scripts/policy.ts)
//   policy-apply <policy> <by> <hash>       apply it, if the install is still as planned (likewise)
//   tool-addresses                          which tool address tags tools hold (kuriko upgrade tops up the rest)
//   person-plan <email> <tools-to>          what removing someone would change (kuriko person remove)
//   person-remove <email> <tools-to> <by>   remove them: sign them out everywhere, hand over their tools
//   signing-keys                            after a new auth secret: delete keys made with an older one
//   tools-to-remove                         archived tools, which kuriko tools remove offers
//   tools-remove <by> <tool>...             remove them from the database, once the CLI has removed them from the cloud
//
// <policy> is the checked policy file as base64 JSON. Results are printed as one line starting
// with RESULT_PREFIX, for the CLI to read back from the job's logs.
import { diffPolicy, parsePolicy, policyToFile, type PolicyState } from "@kuriko/access";
import { applyPolicy, connect, lastPolicyApply, personHoldings, policyHash, readPolicyState, removeArchivedTool, removePerson, takenOriginTags, archivedToolsToRemove } from "@kuriko/db";

import { googleWorkspaceGroups } from "../src/lib/google-groups.ts";
import { getAuth } from "../src/lib/auth.ts";
import { keysFromOtherSecrets } from "../src/lib/auth-keys.ts";

const [task, ...args] = process.argv.slice(2);
const ROLES = new Set(["Viewer", "Builder", "Admin"]);
const RESULT_PREFIX = "KURIKO_RESULT ";

/** The CLI checked the file already; check again here, since this is what's written. */
function policyArg(b64: string | undefined): PolicyState {
  if (!b64) throw new Error("usage: policy-plan|policy-apply <base64 policy> ...");
  const state = JSON.parse(Buffer.from(b64, "base64").toString("utf8")) as PolicyState;
  // Secret refs arrive resolved (projects/<p>/secrets/<name>), which the file format also accepts.
  return parsePolicy(policyToFile(state), (ref) => ref);
}

async function withDb<T>(fn: (sql: ReturnType<typeof connect>) => Promise<T>): Promise<T> {
  const sql = connect(process.env.DATABASE_URL!, { max: 1 });
  try {
    return await fn(sql);
  } finally {
    await sql.end();
  }
}

async function main(): Promise<number> {
  switch (task) {
    case "check-groups": {
      const [email, ...groups] = args;
      if (!email || !groups.length) throw new Error("usage: check-groups <email> <group-email>...");
      // As kuriko-web, which looks groups up at every sign-in: the check is whether Google lets it.
      // This job runs as kuriko-migrate, so it borrows a short-lived token for kuriko-web's account.
      // Only Google Cloud installs look groups up this way today (`kuriko install` on Google Cloud runs it).
      const { gcpGoogleGroupsIdentity } = await import("@kuriko/adapter-gcp/google-groups");
      const asWeb = gcpGoogleGroupsIdentity({ actAs: process.env.KURIKO_WEB_SERVICE_ACCOUNT || undefined });
      const found = await googleWorkspaceGroups({ getToken: () => asWeb.token() })(email, groups);
      console.log(`groups for ${email}: ${found.length ? found.join(", ") : "(none of those)"}`);
      return found.includes(groups[0]!.toLowerCase()) ? 0 : 3;
    }
    case "role-rules": {
      const rules = args.map((a) => {
        const i = a.lastIndexOf("=");
        const [group, role] = [a.slice(0, i).toLowerCase(), a.slice(i + 1)];
        if (i < 1 || !ROLES.has(role)) throw new Error(`Expected <group-email>=<Viewer|Builder|Admin>, got: ${a}`);
        return { group, role };
      });
      const sql = connect(process.env.DATABASE_URL!, { max: 1 });
      try {
        for (const r of rules)
          await sql`insert into role_rules (idp_group, role) values (${r.group}, ${r.role})
                    on conflict (idp_group) do update set role = excluded.role`;
        console.log(`role rules: ${rules.map((r) => `${r.group} → ${r.role}`).join(", ")}`);
      } finally {
        await sql.end();
      }
      return 0;
    }
    case "policy-plan": {
      const want = policyArg(args[0]);
      const out = await withDb(async (sql) => {
        const have = await readPolicyState(sql);
        return { hash: policyHash(have), changes: diffPolicy(have, want), connectors: have.connectors, lastApply: await lastPolicyApply(sql) };
      });
      console.log(RESULT_PREFIX + JSON.stringify(out));
      return 0;
    }
    case "policy-apply": {
      const [b64, by, expect] = args;
      if (!by || !expect) throw new Error("usage: policy-apply <base64 policy> <by> <plan hash>");
      const changes = await withDb((sql) => applyPolicy(sql, policyArg(b64), { by, expect }));
      console.log(RESULT_PREFIX + JSON.stringify({ changes }));
      return 0;
    }
    case "tool-addresses": {
      const taken = await withDb((sql) => takenOriginTags(sql));
      console.log(RESULT_PREFIX + JSON.stringify({ taken: [...taken].sort() }));
      return 0;
    }
    case "person-plan":
    case "person-remove": {
      const [email, toolsTo, by] = args.map((a) => a.toLowerCase());
      if (!email || !toolsTo || (task === "person-remove" && !by)) throw new Error(`usage: ${task} <email> <tools-to> ${task === "person-remove" ? "<by>" : ""}`);
      const out = await withDb(async (sql) => {
        // Their tools go to someone who has signed in (a typo would hand them to nobody), and is staying.
        const [heir] = await sql`select 1 from "user" where lower(email) = ${toolsTo}`;
        if (!heir) throw new Error(`${toolsTo} has never signed in to Kuriko, so can't take over tools. Pick someone who has.`);
        if (toolsTo === email) throw new Error("Their tools must go to someone else.");
        const [signedIn] = await sql<{ n: number }[]>`
          select count(*)::int as n from session s join "user" u on u.id = s."userId" where lower(u.email) = ${email} and s."expiresAt" > now()`;
        const [known] = await sql<{ id: string }[]>`select id from "user" where lower(email) = ${email}`;
        if (task === "person-plan") return { known: !!known, sessions: signedIn?.n ?? 0, ...(await personHoldings(sql, email)) };
        // Their kuriko-web id, so the gateway refuses their tokens even if it never saw one before.
        const held = await removePerson(sql, email, toolsTo, by!, known?.id ?? "");
        // Sessions, sign-in identities and every MCP token go with the user (all cascade). Their
        // access tokens still in flight are refused by the gateway, since the address is marked removed.
        await sql`delete from "user" where lower(email) = ${email}`;
        return { known: !!known, sessions: signedIn?.n ?? 0, ...held };
      });
      console.log(RESULT_PREFIX + JSON.stringify(out));
      return 0;
    }
    case "signing-keys": {
      // Run by kuriko upgrade once kuriko-web is on a new auth secret (S17): keys made with the old
      // secret are deleted, so the old secret can't sign anything the gateway accepts. Better Auth
      // makes a new key on the next sign-in; AI apps refresh their tokens, or sign in again.
      const { secretConfig } = await getAuth().$context;
      const removed = await withDb(async (sql) => {
        const keys = await sql<{ id: string; privateKey: string }[]>`select id, "privateKey" from jwks`;
        const stale = await keysFromOtherSecrets(keys, secretConfig);
        if (stale.length) await sql`delete from jwks where id = any(${stale})`;
        return { removed: stale.length, kept: keys.length - stale.length };
      });
      console.log(RESULT_PREFIX + JSON.stringify(removed));
      return 0;
    }
    case "tools-to-remove": {
      const waiting = await withDb((sql) => archivedToolsToRemove(sql));
      console.log(RESULT_PREFIX + JSON.stringify(waiting));
      return 0;
    }
    case "tools-remove": {
      // Only tools still archived: one restored meanwhile stays (removeArchivedTool checks).
      const [by, ...ids] = args;
      if (!by || !ids.length) throw new Error("usage: tools-remove <by> <tool>...");
      const removed = await withDb(async (sql) => {
        const out: string[] = [];
        for (const id of ids) if (await removeArchivedTool(sql, id, by)) out.push(id);
        return out;
      });
      console.log(RESULT_PREFIX + JSON.stringify({ removed }));
      return 0;
    }
    default:
      throw new Error(`Unknown task: ${task ?? "(none)"}`);
  }
}

main().then(
  (code) => process.exit(code),
  (e: unknown) => {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  },
);
