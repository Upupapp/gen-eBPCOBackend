/**
 * One plural helper for server-made text (standards round, 6 Dec 2026): never
 * "1 records" and never "record(s)".
 *
 *   plural(1, 'record')            -> "1 record"
 *   plural(3, 'record')            -> "3 records"
 *   plural(2, 'business', 'businesses') -> "2 businesses"
 */
export function plural(count: number, one: string, many = `${one}s`): string {
  return `${count.toLocaleString('en-PH')} ${count === 1 ? one : many}`;
}

/** Just the word: pluralWord(1, 'character') -> "character". */
export function pluralWord(count: number, one: string, many = `${one}s`): string {
  return count === 1 ? one : many;
}
