import type { CSSProperties } from "react";
import { EMAIL_NOT_VERIFIED, GROUPS_LOOKUP_FAILED, NOT_COMPANY_ACCOUNT } from "@/lib/auth.ts";
import { env } from "@/lib/env.ts";
import { KurikoLogo, ScribbleShapes, WriteOn } from "@/components/brand.tsx";
import { ShieldCheck } from "@/components/ui.tsx";
import { SignInButton } from "./sign-in-button.tsx";

// Reads the install's IdP at request time, not build time.
export const dynamic = "force-dynamic";
export const metadata = { title: "Sign in" };

const KNOWN_CLIENTS: Record<string, string> = {
  "https://claude.ai/oauth/claude-code-client-metadata": "Claude Code",
  "https://claude.ai/oauth/mcp-oauth-client-metadata": "Claude",
};

const REASSIGNED = "This email address belonged to someone else in Kuriko. Ask your Kuriko admin to run kuriko person remove for them, then sign in again.";

/** Plain words for the errors SSO can come back with. Anything else gets a generic message. */
const ERRORS: Record<string, string> = {
  access_denied: "Sign-in was cancelled.",
  // Better Auth's code, spaces and all: this address belonged to another person in Kuriko.
  "account not linked": REASSIGNED,
  account_not_linked: REASSIGNED,
  signup_disabled: "Your account isn't allowed to sign in to Kuriko.",
  invalid_callback: "Sign-in couldn't finish. Try again.",
  [EMAIL_NOT_VERIFIED]: "Your sign-in provider says this email address isn't verified. Verify it there, then sign in again.",
  [NOT_COMPANY_ACCOUNT]: "Kuriko is only for your company's own accounts. Sign in with your work account, or ask your Kuriko admin.",
  [GROUPS_LOOKUP_FAILED]: "Kuriko couldn't check your groups. Try again, or ask your Kuriko admin if it keeps happening.",
};

type Search = Promise<Record<string, string | string[] | undefined>>;
const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);
const rise = (d: string) => ({ "--d": d }) as CSSProperties;

export default async function SignIn({ searchParams }: { searchParams: Search }) {
  const q = await searchParams;
  const client = first(q.client_id);
  const via = client ? (KNOWN_CLIENTS[client] ?? "an app") : null;
  const error = first(q.error);
  const idp = env.idp;
  const google = new URL(idp.issuer).origin === "https://accounts.google.com";
  const domains = idp.domain.split(",").map((d) => d.trim()).filter(Boolean);

  return (
    <main className="relative flex flex-1 flex-col items-center justify-center overflow-hidden px-6 py-16">
      <div aria-hidden className="kuriko-dots pointer-events-none absolute inset-0 [mask-image:radial-gradient(ellipse_55%_50%_at_50%_45%,black,transparent)]" />
      <div className="relative w-full max-w-sm">
        <div className="flex items-center justify-between">
          <KurikoLogo animated className="text-2xl" />
          <ScribbleShapes className="w-20" />
        </div>

        <WriteOn className="mt-16 text-3xl leading-snug">{via ? `Sign in to connect ${via}` : "Sign in to start building"}</WriteOn>

        <div className="kuriko-rise" style={rise("0.45s")}>
          <p className="mt-5 text-sm leading-relaxed text-pretty text-muted-foreground">
            {via ? (
              <>
                {via} will use Kuriko <strong className="font-medium text-foreground">as you</strong>: only the tools and data you&apos;re allowed to see. You&apos;ll confirm on the next screen.
              </>
            ) : (
              <>
                Use your {domains.length ? <strong className="font-medium text-foreground">{domains.join(" or ")}</strong> : "company"} account. There&apos;s no separate Kuriko password.
              </>
            )}
          </p>

          {error && (
            <p role="alert" className="mt-6 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-sm text-destructive">
              {ERRORS[error] ?? "Sign-in didn't work. Try again, or ask your Kuriko admin if it keeps happening."}
            </p>
          )}

          <SignInButton providerId={idp.providerId} provider={google ? "google" : "sso"} chooseAccount={q["signed-out"] === "1"} />

          <p className="mt-8 flex items-start gap-1.5 text-xs leading-relaxed text-muted-foreground">
            <ShieldCheck className="mt-px size-3.5 shrink-0 text-emerald-500" />
            You&apos;ll only see the tools and data your groups allow. Everything you open is recorded in the audit log.
          </p>
        </div>
      </div>
    </main>
  );
}
