/** URL aceita só se http(s) — defense-in-depth. Pure. */
export function isSafeUrl(u: string | undefined): boolean {
  return !!u && /^https?:\/\//i.test(u);
}
