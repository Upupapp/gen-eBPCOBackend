import { z } from 'zod';

import './zod-messages';

/**
 * Zod 4 replaced every default validation text; these are the zod 3 words
 * the portals have been showing, kept on purpose (2026-11-14).
 */
describe('zod messages', () => {
  function messages(schema: z.ZodType, value: unknown): string[] {
    const result = schema.safeParse(value);
    if (result.success) throw new Error('expected a validation failure');
    return result.error.issues.map((issue) => issue.message);
  }

  it('says Required for a missing field and names the wrong type otherwise', () => {
    const shape = z.object({ name: z.string(), age: z.number() });
    expect(messages(shape, { age: 3 })).toEqual(['Required']);
    expect(messages(shape, { name: 5, age: 3 })).toEqual(['Expected string, received number']);
    expect(messages(shape, { name: 'a', age: null })).toEqual(['Expected number, received null']);
    expect(messages(shape, { name: 'a', age: [] })).toEqual(['Expected number, received array']);
    expect(messages(z.coerce.number(), 'abc')).toEqual(['Expected number, received nan']);
    expect(messages(z.number().int(), 1.5)).toEqual(['Expected integer, received float']);
  });

  it('words lengths and bounds as before', () => {
    expect(messages(z.string().min(3), 'ab')).toEqual(['String must contain at least 3 character(s)']);
    expect(messages(z.string().max(2), 'abc')).toEqual(['String must contain at most 2 character(s)']);
    expect(messages(z.string().length(4), 'abc')).toEqual(['String must contain exactly 4 character(s)']);
    expect(messages(z.array(z.string()).min(1), [])).toEqual(['Array must contain at least 1 element(s)']);
    expect(messages(z.array(z.string()).max(1), ['a', 'b'])).toEqual(['Array must contain at most 1 element(s)']);
    expect(messages(z.number().min(1), 0)).toEqual(['Number must be greater than or equal to 1']);
    expect(messages(z.number().positive(), 0)).toEqual(['Number must be greater than 0']);
    expect(messages(z.number().max(10), 11)).toEqual(['Number must be less than or equal to 10']);
  });

  it('words enums, literals, formats and unknown keys as before', () => {
    expect(messages(z.enum(['a', 'b']), 'c')).toEqual(["Invalid enum value. Expected 'a' | 'b', received 'c'"]);
    expect(messages(z.object({ kind: z.enum(['a', 'b']) }), {})).toEqual(['Required']);
    expect(messages(z.literal('yes'), 'no')).toEqual(['Invalid literal value, expected "yes"']);
    expect(messages(z.string().regex(/^\d+$/), 'x')).toEqual(['Invalid']);
    expect(messages(z.string().email(), 'x')).toEqual(['Invalid email']);
    expect(messages(z.object({ a: z.string() }).strict(), { a: 'x', b: 1, c: 2 }))
      .toEqual(["Unrecognized key(s) in object: 'b', 'c'"]);
    expect(messages(z.string().refine(() => false), 'x')).toEqual(['Invalid input']);
  });

  it('leaves the messages the code writes itself alone', () => {
    expect(messages(z.string().min(1, 'Enter the business name.'), '')).toEqual(['Enter the business name.']);
    expect(messages(z.string().refine(() => false, { message: 'Not a TIN.' }), 'x')).toEqual(['Not a TIN.']);
    const checked = z.string().superRefine((_value, ctx) => {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Pick a barangay.' });
    });
    expect(messages(checked, 'x')).toEqual(['Pick a barangay.']);
  });
});
