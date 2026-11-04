/**
 * The use or character of occupancy (LGU initial findings, 4 Nov 2026: "step 1
 * is business type, no option for residential, institutional").
 *
 * The National Building Code groups a building by its use, A to J, and the
 * Unified Building Permit form asks for it. Kept in the application's form
 * (`form.occupancyGroup`, and `form.occupancyOther` for "Others (specify)"),
 * asked of a Building Permit and a Certificate of Occupancy.
 *
 * A value given is checked whenever the form is saved; a missing one only
 * when the application is filed, because a draft may be half-chosen.
 */

const OCCUPANCY_GROUPS =['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J', 'other'] as const;

/** The permit types whose application asks for it. */
const ASKED_OF: readonly string[] = ['Building Permit', 'Certificate of Occupancy'];

export interface OccupancyProblem {
  /** Where in the request, for a client to point at the field. */
  readonly pointer: string;
  /** In the applicant's words. */
  readonly detail: string;
}

const answers = (form: unknown): Record<string, unknown> =>
  (typeof form === 'object' && form !== null ? form as Record<string, unknown> : {});

const absent = (value: unknown): boolean => value === undefined || value === null || value === '';

/** A value that is there and is not one of the groups, or "Others" left unspecified; null when fine. */
export function occupancyValueProblem(form: unknown): OccupancyProblem | null {
  const record = answers(form);
  const group = record['occupancyGroup'];
  if (absent(group)) return null;
  if (typeof group !== 'string' || !(OCCUPANCY_GROUPS as readonly string[]).includes(group)) {
    return {
      pointer: '/form/occupancyGroup',
      detail: 'The use or character of occupancy must be one of Groups A to J, or Others (specify).',
    };
  }
  if (group === 'other') {
    const other = record['occupancyOther'];
    const text = typeof other === 'string' ? other.trim() : '';
    if (text.length < 3 || text.length > 120) {
      return { pointer: '/form/occupancyOther', detail: 'Specify the use of the building, in 3 to 120 characters.' };
    }
  }
  return null;
}

/** What filing needs: a valid value, and one at all for a Building Permit or a Certificate of Occupancy. */
export function occupancyFilingProblem(permitType: string, form: unknown): OccupancyProblem | null {
  const value = occupancyValueProblem(form);
  if (value !== null) return value;
  if (!ASKED_OF.includes(permitType) || !absent(answers(form)['occupancyGroup'])) return null;
  return { pointer: '/form/occupancyGroup', detail: 'Choose the use or character of occupancy.' };
}
