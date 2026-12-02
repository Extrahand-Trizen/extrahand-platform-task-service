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

export type BookNowCatalogDescription = {
  longDescription?: string | null;
  shortDescription?: string | null;
  includes?: string[] | null;
  excludes?: string[] | null;
  quantity?: number;
  serviceName: string;
  fallbackDescription?: string | null;
};

export function normalizeOperationsScopeSlug(value: string): string {
  return value.trim().toLowerCase().replace(/[-_\s]+/g, '-');
}

export function buildBookNowCatalogTaskDescription(
  content: BookNowCatalogDescription,
): string {
  const longDescription = String(content.longDescription || '').trim();
  const shortDescription = String(content.shortDescription || '').trim();
  const includes = (content.includes || []).map((item) => item.trim()).filter(Boolean);
  const excludes = (content.excludes || []).map((item) => item.trim()).filter(Boolean);
  const scopeSections: string[] = [];

  if (includes.length > 0) {
    scopeSections.push(`What's included:\n${includes.map((item) => `• ${item}`).join('\n')}`);
  }
  if (excludes.length > 0) {
    scopeSections.push(`Not included:\n${excludes.map((item) => `• ${item}`).join('\n')}`);
  }

  const duplicateShortDescription =
    longDescription &&
    shortDescription &&
    longDescription === shortDescription &&
    scopeSections.length > 0;
  const catalogDescription =
    (duplicateShortDescription ? '' : longDescription) || scopeSections.join('\n\n');
  if (!catalogDescription) {
    return String(content.fallbackDescription || '').trim();
  }

  const quantity = Math.max(1, Math.floor(Number(content.quantity) || 1));
  const quantityDescription =
    quantity > 1 ? `${content.serviceName.trim()} × ${quantity}` : '';
  return [quantityDescription, catalogDescription].filter(Boolean).join('\n\n');
}

export function buildOperationsBookingTaskScope(
  scope: OperationsSkuScope | null | undefined,
): OperationsBookingTaskScope | undefined {
  if (!scope) return undefined;

  const includes = (scope.includes || []).map((item) => item.trim()).filter(Boolean);
  const excludes = (scope.excludes || []).map((item) => item.trim()).filter(Boolean);
  const description = buildBookNowCatalogTaskDescription({
    longDescription: scope.longDescription,
    shortDescription: scope.shortDescription,
    includes,
    excludes,
    serviceName: '',
    fallbackDescription: scope.shortDescription,
  });
  if (!description && !includes.length && !excludes.length) return undefined;

  return {
    ...(description ? { taskDescription: description } : {}),
    serviceIncludes: includes,
    serviceNotIncludes: excludes,
  };
}
