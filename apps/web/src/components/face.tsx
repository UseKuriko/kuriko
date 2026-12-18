"use client";

import { useState, type CSSProperties, type ReactNode } from "react";
import { cx } from "@/components/ui.tsx";

/**
 * Someone's picture from sign-in (the IdP's picture claim), or the fallback when there's none or it
 * doesn't load. no-referrer: the IdP's image host doesn't learn which Kuriko page showed it.
 */
export function Face({ image, fallback = null, className, style }: { image: string | null; fallback?: ReactNode; className?: string; style?: CSSProperties }) {
  const [broken, setBroken] = useState(false);
  if (!image || broken) return fallback;
  return <img src={image} alt="" aria-hidden referrerPolicy="no-referrer" onError={() => setBroken(true)} className={cx("shrink-0 rounded-full object-cover", className)} style={style} />;
}
