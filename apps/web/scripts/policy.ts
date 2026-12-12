// policy.yaml plan and apply, run through the migrate job:
//   gcloud run jobs execute kuriko-migrate --args=scripts/policy.ts,plan,<base64 policy.yaml>
//   az containerapp job start -n kuriko-migrate -g <group> --command node --args scripts/policy.ts plan <base64 policy.yaml>
// The interface is described in ../src/lib/policy-task.ts.
import { connect } from "@kuriko/db";
import { thisJobRun } from "../src/lib/cloud.ts";
import { policyTask, runPolicyTask } from "../src/lib/policy-task.ts";

async function main() {
  const task = policyTask(process.argv.slice(2));
  // A Google Cloud migrate job moves to a new release before its module does (upgrade step 1), and
  // modules before 0.19 didn't say which cloud it's in.
  const job = await thisJobRun(process.env.KURIKO_CLOUD || "gcp");
  const sql = connect(process.env.DATABASE_URL!, { max: 1 });
  try {
    for (const line of await runPolicyTask(task, { sql, job, dataSourceSecrets: process.env.KURIKO_DATA_SOURCE_SECRETS })) console.log(line);
  } finally {
    await sql.end();
  }
}

main().then(
  () => process.exit(0),
  (e: unknown) => {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  },
);
