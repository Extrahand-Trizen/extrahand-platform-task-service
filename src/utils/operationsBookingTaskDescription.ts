export type OperationsSkuScope = {
  shortDescription?: string | null;
  longDescription?: string | null;
  includes?: string[] | null;
  excludes?: string[] | null;
};

export type OperationsBookingTaskScope = {
  taskDescription?: string;
  serviceIncludes: string[];
  serviceNotIncludes: string[];
};

export function normalizeOperationsScopeSlug(value: string): string {
  return value.trim().toLowerCase().replace(/[-_\s]+/g, '-');
}

export function buildOperationsBookingTaskScope(
  scope: OperationsSkuScope | null | undefined,
): OperationsBookingTaskScope | undefined {
  if (!scope) return undefined;

  const description = scope.longDescription?.trim() || scope.shortDescription?.trim();
  const includes = (scope.includes || []).map((item) => item.trim()).filter(Boolean);
  const excludes = (scope.excludes || []).map((item) => item.trim()).filter(Boolean);
  if (!description && !includes.length && !excludes.length) return undefined;

  return {
    ...(description ? { taskDescription: description } : {}),
    serviceIncludes: includes,
    serviceNotIncludes: excludes,
  };
}
