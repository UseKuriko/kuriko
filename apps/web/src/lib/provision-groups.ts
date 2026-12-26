import { APIError } from "better-auth/api";

/** The sign-in error when Kuriko couldn't look up the person's groups during provisioning. */
export const GROUPS_LOOKUP_FAILED = "groups_lookup_failed";

/**
 * Reads the person's groups during sign-in provisioning.
 *
 * `@better-auth/sso` doesn't catch errors thrown from `provisionUser`, so an exception from the
 * group lookup would leave the callback as a bare 500. Redirect back to `/sign-in` instead using
 * the same `FOUND` APIError `ctx.redirect` produces (no session cookie has been set yet).
 */
export async function readProvisionGroups(o: {
  baseUrl: string;
  lookup: () => Promise<unknown>;
  onError?: (err: unknown) => void;
}): Promise<string[]> {
  let raw: unknown;
  try {
    raw = await o.lookup();
  } catch (err) {
    o.onError?.(err);
    const location = new URL(`/sign-in?error=${GROUPS_LOOKUP_FAILED}`, o.baseUrl).href;
    throw new APIError("FOUND", undefined, new Headers({ location }));
  }
  return Array.isArray(raw) ? raw.filter((g): g is string => typeof g === "string") : [];
}
