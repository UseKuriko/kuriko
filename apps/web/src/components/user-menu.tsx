"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { authClient } from "@/lib/auth-client.ts";
import { KURIKO_COLORS } from "@/components/brand.tsx";
import { Face } from "@/components/face.tsx";
import { cx } from "@/components/ui.tsx";

/** Who's signed in, at the right of the header (their picture from sign-in, or initials); opens a menu with Sign out. */
export function UserMenu({ name, email, image }: { name: string; email: string; image: string | null }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const item = useRef<HTMLButtonElement>(null);
  const router = useRouter();
  const initials =
    name
      .split(" ")
      .map((w) => w[0])
      .filter(Boolean)
      .slice(0, 2)
      .join("")
      .toUpperCase() || "?";

  useEffect(() => {
    if (!open) return;
    item.current?.focus();
    const outside = (e: MouseEvent) => !root.current?.contains(e.target as Node) && setOpen(false);
    const escape = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", outside);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("mousedown", outside);
      document.removeEventListener("keydown", escape);
    };
  }, [open]);

  async function signOut() {
    setBusy(true);
    await authClient.signOut();
    // The identity provider still remembers who they were: asking it to show its account chooser on
    // the next sign-in is what lets someone come back as somebody else.
    router.push("/sign-in?signed-out=1");
  }

  return (
    <div ref={root} className="relative">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`${name}, account menu`}
        className={cx("flex items-center gap-3 rounded-lg py-1 pr-1 pl-2 transition-colors hover:bg-muted", open && "bg-muted")}
      >
        <span className="hidden text-right leading-tight sm:block">
          <span className="block text-sm font-medium">{name}</span>
          <span className="block text-xs text-muted-foreground">{email}</span>
        </span>
        <Face
          image={image}
          className="size-8"
          fallback={
            <span aria-hidden className="flex size-8 items-center justify-center rounded-full text-xs font-semibold text-white" style={{ background: KURIKO_COLORS.square }}>
              {initials}
            </span>
          }
        />
      </button>
      {open && (
        <div role="menu" aria-label="Account" className="absolute top-full right-0 z-30 mt-1.5 w-56 overflow-hidden rounded-xl border bg-card p-1 text-card-foreground shadow-lg">
          <div className="border-b px-2.5 pt-1.5 pb-2.5 sm:hidden">
            <p className="truncate text-sm font-medium">{name}</p>
            <p className="truncate text-xs text-muted-foreground">{email}</p>
          </div>
          <button
            ref={item}
            type="button"
            role="menuitem"
            onClick={signOut}
            disabled={busy}
            className="mt-1 flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-sm outline-none hover:bg-muted focus-visible:bg-muted disabled:opacity-60 sm:mt-0"
          >
            <svg viewBox="0 0 24 24" className="size-4 text-muted-foreground" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
              <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9" />
            </svg>
            {busy ? "Signing out…" : "Sign out"}
          </button>
        </div>
      )}
    </div>
  );
}
