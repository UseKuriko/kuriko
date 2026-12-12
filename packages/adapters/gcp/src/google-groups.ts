// Google Workspace's groups, read as the install's web app (kuriko-web), which a Workspace admin gives
// the Groups Reader role. On Cloud Run that's simply the app's own service account.
import { GoogleAuth, Impersonated } from "google-auth-library";
import type { GoogleGroupsIdentity } from "@kuriko/adapter-core";

export const GROUPS_SCOPE = "https://www.googleapis.com/auth/cloud-identity.groups.readonly";

export interface GcpGoogleGroupsConfig {
  /**
   * Borrow this service account's identity instead of using our own: the migrate job (kuriko-migrate)
   * checking groups exactly as kuriko-web will see them. Needs Token Creator on it.
   */
  actAs?: string;
  /** For tests: where a token for these scopes comes from. */
  tokenFor?: (scopes: string[], actAs: string | undefined) => Promise<string | null | undefined>;
}

async function googleToken(scopes: string[], actAs: string | undefined) {
  if (!actAs) return new GoogleAuth({ scopes }).getAccessToken();
  const asOther = new Impersonated({
    sourceClient: await new GoogleAuth({ scopes: ["https://www.googleapis.com/auth/cloud-platform"] }).getClient(),
    targetPrincipal: actAs,
    targetScopes: scopes,
    lifetime: 300,
  });
  return (await asOther.getAccessToken()).token;
}

export function gcpGoogleGroupsIdentity(cfg: GcpGoogleGroupsConfig = {}): GoogleGroupsIdentity {
  const tokenFor = cfg.tokenFor ?? googleToken;
  return {
    async token() {
      const t = await tokenFor([GROUPS_SCOPE], cfg.actAs);
      if (!t) throw new Error("Google gave no token for reading groups");
      return t;
    },
  };
}
