import Link from "next/link";
import { canAdminister, type Principal } from "@kuriko/access";
import { KurikoLogo } from "@/components/brand.tsx";
import { buttonClass, cx } from "@/components/ui.tsx";
import { UserMenu } from "@/components/user-menu.tsx";
import { myPicture } from "@/lib/principal.ts";

/** The bar along the top of every signed-in page. Pass `image` if the page has already read it. */
export async function AppHeader({ p, image, inAdmin = false }: { p: Principal; image?: string | null; inAdmin?: boolean }) {
  const picture = image === undefined ? await myPicture(p) : image;
  return (
    <header className="sticky top-0 z-20 border-b bg-background/70 backdrop-blur-md supports-[backdrop-filter]:bg-background/50">
      <nav className={cx("mx-auto flex h-14 items-center justify-between px-6", inAdmin ? "max-w-7xl" : "max-w-5xl")}>
        <Link href="/" aria-label="Kuriko home">
          <KurikoLogo animated className="text-xl" />
        </Link>
        <div className="flex items-center gap-3">
          {/* A plain link: the admin pages check access through SSO on every full page load. */}
          {canAdminister(p) && (
            <a href="/admin" aria-current={inAdmin ? "page" : undefined} className={buttonClass("ghost", "md", cx(inAdmin && "bg-muted text-foreground"))}>
              Admin
            </a>
          )}
          <UserMenu name={p.name} email={p.email} image={picture} />
        </div>
      </nav>
    </header>
  );
}
