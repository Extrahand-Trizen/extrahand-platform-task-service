export function isBookNowScopeDescription(value: string | undefined): boolean {
  if (!value?.trim()) return false;

  let sectionCount = 0;
  let itemCount = 0;

  for (const rawLine of value.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    if (/^(?:what(?:'s|\s+is)?\s+included|not\s+included):$/i.test(line)) {
      sectionCount += 1;
      continue;
    }

    if (/^(?:\u2022|[-*])\s+\S/.test(line)) {
      itemCount += 1;
      continue;
    }

    return false;
  }

  return sectionCount > 0 && itemCount > 0;
}
