/** Normalize MPN for matching only; preserve meaningful punctuation/spacing collisions visibly. */
export function normalizeMpn(value: string): string {
  return value.normalize('NFKC').trim().replace(/\s+/g, ' ').toUpperCase();
}

/** Extract a derived MPN from observed product titles (brackets first, then trailing parentheses). */
export function extractMpnFromTitle(title: string): string | null {
  const normalized = title.normalize('NFKC');
  const bracket = /\[([^\]]+)\]/.exec(normalized);
  if (bracket?.[1]) return normalizeMpn(bracket[1]);
  const paren = /\(([^()]+)\)\s*$/.exec(normalized);
  if (paren?.[1]) return normalizeMpn(paren[1]);
  return null;
}

export function isLikelyGpuTitle(title: string): boolean {
  return /\b(geforce|radeon|rtx|rx\s?\d|gtx)\b/i.test(title) && !/\b(cooler|fan|kuler|вентилятор|кулер|ноутбук|laptop)\b/i.test(title);
}
