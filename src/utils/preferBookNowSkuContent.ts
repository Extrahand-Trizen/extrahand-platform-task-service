type BookNowSkuScopeContent = {
  includes?: readonly unknown[];
  excludes?: readonly unknown[];
};

function scopeItemCount(content: BookNowSkuScopeContent): number {
  return (Array.isArray(content.includes) ? content.includes.length : 0) +
    (Array.isArray(content.excludes) ? content.excludes.length : 0);
}

export function preferBookNowSkuContent<T extends BookNowSkuScopeContent>(
  current: T | undefined,
  candidate: T,
): T {
  if (!current) return candidate;
  return scopeItemCount(candidate) > scopeItemCount(current) ? candidate : current;
}
