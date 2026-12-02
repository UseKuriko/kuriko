// Each tool's own address (origin). Tools never share one: browsers keep origins apart, so one tool's
// script can't read another tool's pages, use its sign-in, or call its data as the person looking.
// The address is the gateway answering at another hostname (adapters/core ToolAddresses), one of a
// pool made beforehand by whoever installs Kuriko; the gateway only hands them out, and works out
// which tool a request is for from the host it came in on.
import type { CloudAdapter } from "@kuriko/adapter-core";
import { claimOriginTag, retiredOriginTags, setToolOrigin, takenOriginTags, type Sql, type Tool } from "@kuriko/db";

/** The install has no tool addresses left; an operator adds more. */
export class NoAddressLeft extends Error {
  override name = "NoAddressLeft";
  constructor() {
    super("This install has no tool addresses left. Someone who runs Kuriko adds more: kuriko upgrade does it, or raise tool_address_count if the Terraform module is applied by hand.");
  }
}

const UNIQUE_VIOLATION = "23505";

/**
 * The tool's address, given out the first time it's needed. Two tools asking at once can't get the
 * same one: the database takes each tag once, and the loser asks again.
 *
 * A tag that was never used comes first. Only when none is left does a removed tool's tag go to
 * another tool, once its cooldown has passed (takenOriginTags); browsers' storage there is cleared
 * the first time each opens the new tool (tools-proxy.ts).
 */
export async function toolOrigin(sql: Sql, cloud: CloudAdapter, gatewayUrl: string, tool: Tool): Promise<string> {
  let tag = tool.originTag;
  for (let attempt = 0; !tag; attempt++) {
    const taken = await takenOriginTags(sql);
    const free = cloud.addresses.free(new Set([...taken, ...(await retiredOriginTags(sql))])) ?? cloud.addresses.free(taken);
    if (!free) throw new NoAddressLeft();
    try {
      tag = await claimOriginTag(sql, tool.id, free);
    } catch (e) {
      if ((e as { code?: string }).code !== UNIQUE_VIOLATION || attempt >= 5) throw e;
    }
  }
  const origin = cloud.addresses.origin(gatewayUrl, tag);
  if (tool.origin !== origin) await setToolOrigin(sql, tool.id, origin);
  return origin;
}

/**
 * Whether a host is a tool's own address (a tag, as the adapters make them: <tag>---… on Cloud Run,
 * <tag>.… locally). Those serve their tool and nothing else of the gateway's.
 */
export const isToolHost = (host: string | undefined) => !!host && /^t-[0-9a-f]{8}(---|\.)/i.test(host);

/** The origin a request came in on: this gateway's scheme, and the host the request names. */
export function requestOrigin(gatewayUrl: string, host: string | undefined): string | null {
  if (!host || !/^[a-z0-9.-]+(:[0-9]+)?$/i.test(host)) return null;
  return `${new URL(gatewayUrl).protocol}//${host.toLowerCase()}`;
}
