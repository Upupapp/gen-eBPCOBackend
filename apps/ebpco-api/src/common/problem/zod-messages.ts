import { z } from 'zod';
import { plural } from '../standards/plural';

/**
 * Zod's own validation texts, worded as zod 3 wrote them.
 *
 * Zod 4 came in on 2026-11-14 for its memory-exhaustion fix (zod 3 has none),
 * and it rewrote every default message: "Required" became "Invalid input:
 * expected string, received undefined". Those texts reach people -- a
 * problem's field messages are shown at sign-in, on the password forms and on
 * the records screens -- so the upgrade keeps the words they already knew.
 *
 * Only zod's fallbacks come from here. A `message` the code sets on a schema
 * or an `addIssue` still wins, as it always did.
 *
 * Standards round (6 Dec 2026, EV-22): counts read "1 character" / "3 characters"
 * and "1 item", never "character(s)" or "element(s)".
 */
export function zodV3Message(issue: z.core.$ZodRawIssue): string | undefined {
  const i = issue as unknown as Record<string, unknown>;
  const input = issue.input;
  switch (issue.code) {
    case 'invalid_type': {
      if (input === undefined) return 'Required';
      if (i['expected'] === 'date' && input instanceof Date) return 'Invalid date';
      if (i['expected'] === 'int' && typeof input === 'number') return 'Expected integer, received float';
      return `Expected ${String(i['expected'])}, received ${parsedType(input)}`;
    }
    case 'invalid_value': {
      const values = (i['values'] as unknown[] | undefined) ?? [];
      if (schemaType(issue) === 'literal') return `Invalid literal value, expected ${JSON.stringify(values[0])}`;
      if (input === undefined) return 'Required';
      if (typeof input !== 'string') return `Expected ${joinValues(values)}, received ${parsedType(input)}`;
      return `Invalid enum value. Expected ${joinValues(values)}, received '${input}'`;
    }
    case 'too_small': {
      const n = i['minimum'] as number | bigint;
      const exact = i['exact'] === true;
      const inclusive = i['inclusive'] !== false;
      switch (i['origin']) {
        case 'array':
          return `Array must contain ${exact ? 'exactly' : inclusive ? 'at least' : 'more than'} ${plural(Number(n), 'item')}`;
        case 'string':
          return `String must contain ${exact ? 'exactly' : inclusive ? 'at least' : 'over'} ${plural(Number(n), 'character')}`;
        case 'number':
        case 'int':
        case 'bigint':
          return `Number must be ${exact ? 'exactly equal to ' : inclusive ? 'greater than or equal to ' : 'greater than '}${n}`;
        case 'date':
          return `Date must be ${exact ? 'exactly equal to ' : inclusive ? 'greater than or equal to ' : 'greater than '}${String(new Date(Number(n)))}`;
        default:
          return 'Invalid input';
      }
    }
    case 'too_big': {
      const n = i['maximum'] as number | bigint;
      const exact = i['exact'] === true;
      const inclusive = i['inclusive'] !== false;
      switch (i['origin']) {
        case 'array':
          return `Array must contain ${exact ? 'exactly' : inclusive ? 'at most' : 'less than'} ${plural(Number(n), 'item')}`;
        case 'string':
          return `String must contain ${exact ? 'exactly' : inclusive ? 'at most' : 'under'} ${plural(Number(n), 'character')}`;
        case 'number':
        case 'int':
          return `Number must be ${exact ? 'exactly' : inclusive ? 'less than or equal to' : 'less than'} ${n}`;
        case 'bigint':
          return `BigInt must be ${exact ? 'exactly' : inclusive ? 'less than or equal to' : 'less than'} ${n}`;
        case 'date':
          return `Date must be ${exact ? 'exactly' : inclusive ? 'smaller than or equal to' : 'smaller than'} ${String(new Date(Number(n)))}`;
        default:
          return 'Invalid input';
      }
    }
    case 'invalid_format':
      switch (i['format']) {
        case 'regex':
          return 'Invalid';
        case 'starts_with':
          return `Invalid input: must start with "${String(i['prefix'])}"`;
        case 'ends_with':
          return `Invalid input: must end with "${String(i['suffix'])}"`;
        case 'includes':
          return `Invalid input: must include "${String(i['includes'])}"`;
        default:
          return `Invalid ${String(i['format'])}`;
      }
    case 'not_multiple_of':
      return `Number must be a multiple of ${String(i['divisor'])}`;
    case 'unrecognized_keys':
      return `Unrecognized key(s) in object: ${joinValues((i['keys'] as string[]) ?? [], ', ')}`;
    case 'invalid_union':
    case 'custom':
      return 'Invalid input';
    default:
      return undefined;
  }
}

/** Zod 3's names for what it was given: "nan", "array" and "null" rather than "number" and "object". */
function parsedType(value: unknown): string {
  if (typeof value === 'number') return Number.isNaN(value) ? 'nan' : 'number';
  if (typeof value !== 'object') return typeof value;
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (value instanceof Date) return 'date';
  if (value instanceof Map) return 'map';
  if (value instanceof Set) return 'set';
  if (value instanceof Promise) return 'promise';
  return 'object';
}

function joinValues(values: readonly unknown[], separator = ' | '): string {
  return values.map((value) => (typeof value === 'string' ? `'${value}'` : String(value))).join(separator);
}

function schemaType(issue: z.core.$ZodRawIssue): string | undefined {
  return (issue.inst as { _zod?: { def?: { type?: string } } } | undefined)?._zod?.def?.type;
}

z.config({ customError: zodV3Message });
