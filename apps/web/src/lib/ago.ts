/** "3 hours ago", "2 days ago": plain words, for people who aren't technical. */
export function ago(iso: string, now: number) {
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (s < 60) return "just now";
  const unit = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"} ago`;
  const m = Math.round(s / 60);
  if (m < 60) return unit(m, "minute");
  const h = Math.round(m / 60);
  if (h < 24) return unit(h, "hour");
  const d = Math.round(h / 24);
  if (d < 7) return d === 1 ? "yesterday" : unit(d, "day");
  if (d < 30) return unit(Math.round(d / 7), "week");
  if (d < 365) return unit(Math.round(d / 30), "month");
  return unit(Math.round(d / 365), "year");
}
