/**
 * Checks of the values in a page's address (`validateSearch`): a value that
 * does not fit counts as missing. Written by hand, not with zod: the routes
 * are in the part of the app that loads first, and zod only loads with the
 * pages that have forms.
 */
export type SearchParams = Record<string, unknown>;

const UUID =
  /^([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}|0{8}-(0{4}-){3}0{12}|f{8}-(f{4}-){3}f{12})$/i;

export const textParam = (value: unknown) => (typeof value === "string" ? value : undefined);

/** An id as the API accepts it. */
export const uuidParam = (value: unknown) =>
  typeof value === "string" && UUID.test(value) ? value : undefined;

export function oneOfParam<const T extends string>(values: readonly T[], value: unknown): T | undefined {
  return values.find((candidate) => candidate === value);
}

/** A page number from 1 to 100,000. */
export function pageParam(value: unknown): number | undefined {
  const page = typeof value === "string" || typeof value === "number" ? Number(value) : Number.NaN;
  return Number.isInteger(page) && page >= 1 && page <= 100_000 ? page : undefined;
}
