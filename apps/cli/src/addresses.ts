// kuriko addresses: how many tool addresses an install has, how many tools hold one, and how many are
// free. Each tool gets an address of its own (a tag on the gateway), and a new tool can't open once none
// is free. kuriko install and upgrade keep a supply; with the Terraform module the team raises
// tool_address_count, and this says when. It also catches the one dangerous change: addresses in use that
// the gateway no longer has (the count was lowered).
import { ADDRESSES_MIN_FREE, ADDRESSES_TOP_UP, DEFAULT_REGION, isProjectId, isRegion } from "./config.ts";
import * as gcp from "./gcp.ts";
import { task } from "./policy.ts";
import { bold, dim, done, say, spinning, step, warn } from "./ui.ts";

const TAG = /^t-[0-9a-f]{8}$/;

/**
 * The tool address tags on a Cloud Run service, from its description. Cloud Run's two APIs name the
 * traffic list differently (spec/status.traffic, traffic/trafficStatuses), so every list is read.
 */
export function poolTags(service: unknown): string[] {
  const found = new Set<string>();
  const visit = (v: unknown, key = "") => {
    if (Array.isArray(v)) return v.forEach((x) => visit(x, key));
    if (!v || typeof v !== "object") return;
    for (const [k, x] of Object.entries(v)) {
      if (k === "tag" && typeof x === "string" && TAG.test(x)) found.add(x);
      else if (typeof x === "object") visit(x, k);
    }
  };
  visit(service);
  return [...found].sort();
}

export interface Usage {
  total: number;
  used: number;
  free: number;
  /**
   * Addresses in use that the gateway doesn't have. In use means held by a tool (archived ones too) or by a tool
   * removed within the waiting period, so a tool holding one can't open, and a removed tool's is harmless.
   */
  missing: string[];
}

export function usage(pool: readonly string[], taken: readonly string[]): Usage {
  const have = new Set(pool);
  const held = [...new Set(taken)];
  return { total: have.size, used: held.filter((t) => have.has(t)).length, free: [...have].filter((t) => !held.includes(t)).length, missing: held.filter((t) => !have.has(t)).sort() };
}

/** The module setting that puts addresses back: tool_address_tags keeps exactly these, whatever tool_address_count is. */
export const restoreSetting = (missing: readonly string[]) => `tool_address_tags = [${[...missing].sort().map((t) => `"${t}"`).join(", ")}]`;

export async function addresses(opts: { project?: string; region?: string }) {
  const { project, region = DEFAULT_REGION } = opts;
  if (!project || !isProjectId(project)) throw new Error("Say which Google Cloud project: kuriko addresses --project <project-id>");
  if (!isRegion(region)) throw new Error(`${region} isn't a region (like europe-west2).`);
  await gcp.requireSignIn({ gcloudOnly: true });

  step(`Tool addresses in ${project}`);
  const a = { project, region };
  const pool = poolTags(await spinning("Reading the gateway's addresses", () => gcp.gatewayService(project, region)));
  const { taken } = await task<{ taken: string[] }>(a, "Checking which tools hold one", ["tool-addresses"], "tool addresses");
  const u = usage(pool, taken);

  done(`${bold(String(u.free))} free of ${u.total} ${dim(`(${u.used} in use: held by tools, or by removed ones in their waiting period)`)}`);
  if (u.missing.length)
    warn(
      `${u.missing.length} address${u.missing.length === 1 ? " in use isn't" : "es in use aren't"} on the gateway any more (${u.missing.slice(0, 3).join(", ")}${u.missing.length > 3 ? ", …" : ""}). ` +
        `A tool holding ${u.missing.length === 1 ? "it" : "one"} can't open. Was tool_address_count lowered? Raising it makes new addresses, not these back.`,
    );
  if (u.missing.length) {
    say(dim("  To give them back, add this to the Kuriko module (the module keeps these whatever tool_address_count is):\n"));
    say(`    ${restoreSetting(u.missing)}`);
    say("");
  }
  if (u.free < ADDRESSES_MIN_FREE) {
    say(`  Fewer than ${ADDRESSES_MIN_FREE} free. A new tool can't open once none is.`);
    say(dim(`  With the Terraform module: raise tool_address_count by ${Math.max(ADDRESSES_TOP_UP - u.free, 1)} or more, never lower it. With kuriko install: kuriko upgrade tops them up.`));
  }
}
