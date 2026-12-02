// kuriko migrate: runs an install's database migration (the kuriko-migrate job) and waits for it, for a
// team that applies the Terraform module from its own pipeline. Kuriko itself can't change its database's
// structure, on purpose: only this job can. kuriko install and upgrade run it themselves.
import { DEFAULT_REGION, isProjectId, isRegion } from "./config.ts";
import * as gcp from "./gcp.ts";
import { job } from "./steps.ts";
import { step } from "./ui.ts";

export async function migrate(opts: { project?: string; region?: string }) {
  const { project, region = DEFAULT_REGION } = opts;
  if (!project || !isProjectId(project)) throw new Error("Say which Google Cloud project: kuriko migrate --project <project-id>");
  if (!isRegion(region)) throw new Error(`${region} isn't a region (like europe-west2).`);
  await gcp.requireSignIn({ gcloudOnly: true });
  step(`Migrating the database in ${project}`);
  await job({ project, region }, "kuriko-migrate", undefined, "Database schema");
}
