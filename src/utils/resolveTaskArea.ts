import { findNearestHyderabadWorkArea } from '../constants/locations/hyderabadWorkAreaCoords';

const PLUS_CODE_RE = /^[A-Z0-9]{2,8}\+[A-Z0-9]{2,}$/i;
const ADDRESS_LIKE_CITY_RE =
  /\b(?:road|rd|street|st|lane|ln|highway|colony|gardens?|layout|cross|junction|phase|block|sector)\b/i;

function isSkippableAddressToken(token: string): boolean {
  const value = String(token || "").trim();
  if (!value) return true;
  if (value.includes("+") || PLUS_CODE_RE.test(value.replace(/\s/g, ""))) return true;
  if (/^[A-Za-z0-9]{1,2}$/.test(value)) return true;
  if (/^(flat|house|h\.?no|door|apt|apartment)\b/i.test(value)) return true;
  return false;
}

export function extractAreaFromAddress(address: string, city?: string): string {
  const parts = String(address || "")
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length === 0) return "";

  const tokens = parts.filter((part) => !isSkippableAddressToken(part));
  const cityNorm = String(city || "").trim().toLowerCase();

  if (cityNorm) {
    const cityIdx = tokens.findIndex((token) => {
      const norm = token.toLowerCase();
      return norm === cityNorm || norm.startsWith(`${cityNorm} `);
    });
    if (cityIdx > 0) {
      for (let i = cityIdx - 1; i >= 0; i -= 1) {
        const candidate = tokens[i]?.trim();
        if (!candidate || isSkippableAddressToken(candidate)) continue;
        return candidate;
      }
    }
  }

  if (tokens.length >= 4) {
    const maybeCity = tokens[tokens.length - 3];
    const maybeArea = tokens[tokens.length - 4];
    if (cityNorm && maybeCity?.toLowerCase() === cityNorm && maybeArea) {
      return maybeArea;
    }
    if (!cityNorm && maybeArea && !isSkippableAddressToken(maybeArea)) {
      return maybeArea;
    }
  }

  return "";
}

export function resolveTaskCityFromAddress(input: {
  address?: string | null;
  city?: string | null;
  state?: string | null;
  pinCode?: string | null;
}): string {
  const city = String(input.city || "").trim();
  const state = String(input.state || "").trim().toLowerCase();
  const pinCode = /^\d{6}$/.test(String(input.pinCode || "").trim())
    ? String(input.pinCode).trim()
    : "";
  const tokens = String(input.address || "")
    .split(",")
    .map((part) =>
      part
        .replace(pinCode ? new RegExp(`\\b${pinCode}\\b`, "g") : /\b\d{6}\b/g, "")
        .replace(/\b\d{6}\b/g, "")
        .trim(),
    )
    .filter((part) => {
      const normalized = part.toLowerCase();
      return (
        Boolean(part) &&
        normalized !== "india" &&
        (!state || (normalized !== state && !normalized.startsWith(`${state} `))) &&
        !isSkippableAddressToken(part)
      );
    });

  // Saved profiles can put a road or locality name in the city field.
  if (city && !ADDRESS_LIKE_CITY_RE.test(city)) return city;

  const cityIndex = tokens.findIndex(
    (token) => token.toLowerCase() === city.toLowerCase(),
  );
  const candidates = cityIndex >= 0 ? tokens.slice(cityIndex + 1) : tokens;
  return candidates[candidates.length - 1] || city;
}

export function resolveTaskAreaForCreate(input: {
  taskArea?: string | null;
  address?: string | null;
  city?: string | null;
  state?: string | null;
  pinCode?: string | null;
}): string {
  const explicit = String(input.taskArea || "").trim();
  if (explicit) return explicit;
  const city = resolveTaskCityFromAddress(input);
  return extractAreaFromAddress(String(input.address || ""), city || input.city || undefined);
}

export function applyTaskAreaToLocation<T extends Record<string, unknown>>(
  location: T | null | undefined,
  taskAreaInput?: {
    taskArea?: string | null;
    legacyTaskArea?: string | null;
  },
): (T & { city?: string; taskArea?: string }) | undefined {
  if (!location) return undefined;

  const address = String(location.address || "");
  const existingTaskArea = String(location.taskArea || "");
  const city = resolveTaskCityFromAddress({
    address,
    city: String(location.city || ""),
    state: String(location.state || ""),
    pinCode: String(location.pinCode || ""),
  });
  let resolvedTaskArea = resolveTaskAreaForCreate({
    taskArea:
      taskAreaInput?.taskArea ||
      taskAreaInput?.legacyTaskArea ||
      existingTaskArea,
    address,
    city,
    state: String(location.state || ""),
    pinCode: String(location.pinCode || ""),
  });

  if (!resolvedTaskArea) {
    const coords = location.coordinates as [number, number] | undefined;
    if (Array.isArray(coords) && coords.length === 2 && typeof coords[1] === 'number') {
      resolvedTaskArea = findNearestHyderabadWorkArea(coords[1], coords[0]) || '';
    }
  }

  if (!resolvedTaskArea && city === location.city) return location;
  return {
    ...location,
    ...(city ? { city } : {}),
    ...(resolvedTaskArea ? { taskArea: resolvedTaskArea } : {}),
  };
}

