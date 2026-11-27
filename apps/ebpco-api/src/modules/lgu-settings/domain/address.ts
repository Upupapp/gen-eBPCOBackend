/**
 * Comparing a place name as people write it with the national list's
 * spelling: case, spacing and punctuation aside ("bagong sirang",
 * "Bagong-Sirang" and "Bagong Sirang" are one barangay). Pure.
 */

/** The letters and digits of a name, lower-cased; ñ kept, everything else dropped. */
export function foldName(name: string): string {
  return name.normalize('NFC').toLowerCase().replace(/[^a-z0-9ñ]+/g, '');
}

/** The list's own spelling of `value`, or null when it is not in the list. */
export function canonicalName(list: readonly string[], value: string): string | null {
  const wanted = foldName(value);
  if (wanted === '') return null;
  return list.find((name) => foldName(name) === wanted) ?? null;
}
