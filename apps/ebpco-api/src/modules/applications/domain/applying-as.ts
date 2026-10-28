/**
 * Who an application is for (owner request, 2026-10-21): "having a business
 * should not be required to create a citizen account" -- a Building Permit or
 * a Certificate of Occupancy is as often for a house as for a shop.
 *
 * Each application says it again, whatever the citizen chose at sign-up, so
 * one account files both. It follows the Unified Building Permit form, whose
 * one owner/applicant block takes a person, or an enterprise with its form of
 * ownership:
 *
 *   - 'residential': a private individual for their own property. No
 *     business. Owner ruling 2026-10-28: a citizen applies only for
 *     themselves -- the "Do you own the property?" question is gone, and an
 *     application for someone else's property is refused; that owner applies
 *     from their own account. `form.propertyOwner` survives only on
 *     applications filed before the ruling.
 *   - 'business': for a registered business or commercial establishment. The
 *     business (with its DTI/SEC/CDA registration) is the owner of record.
 *
 * Kept in `applications.form` (`form.applyingAs`), and read back with the
 * business as the tie-breaker, so an application filed before this existed
 * -- every one of which named a business -- reads as 'business'.
 */

export type ApplyingAs = 'residential' | 'business';

/** Every kind, the default for a permit type (migration 068). */
export const BOTH: readonly ApplyingAs[] = ['residential', 'business'];

/**
 * Why `applyingAs` is not open for this permit type (migration 068: a Sign
 * Permit is a business's), in the applicant's words, or null.
 */
export function applicantKindProblem(
  permitType: string, applyingAs: ApplyingAs, allowed: readonly ApplyingAs[],
): string | null {
  if (allowed.includes(applyingAs)) return null;
  const article = /^[aeiou]/i.test(permitType) ? 'An' : 'A';
  return allowed.includes('business')
    ? `${article} ${permitType} is filed for a business. Apply as Business and choose the business it is for.`
    : `${article} ${permitType} is filed by a private individual. Apply as Residential / Private Individual.`;
}

export function applyingAsOf(form: unknown, businessId: string | null): ApplyingAs {
  const value = typeof form === 'object' && form !== null ? (form as Record<string, unknown>)['applyingAs'] : undefined;
  if (value === 'residential' || value === 'business') return value;
  return businessId === null ? 'residential' : 'business';
}

/** The lot owner a residential application filed before 2026-10-28 named, or null when the applicant owns it. */
export function propertyOwnerOf(form: unknown): string | null {
  const owner = typeof form === 'object' && form !== null ? (form as Record<string, unknown>)['propertyOwner'] : undefined;
  if (typeof owner !== 'object' || owner === null) return null;
  const record = owner as Record<string, unknown>;
  if (record['isApplicant'] !== false) return null;
  return typeof record['name'] === 'string' && record['name'].trim() !== '' ? record['name'].trim() : null;
}

/**
 * Why an application cannot be filed as it stands, in the applicant's words,
 * or null. Checked when it is filed -- a draft may be half-chosen.
 */
export function applyingAsProblem(
  form: unknown, businessId: string | null, permitType?: string, allowed: readonly ApplyingAs[] = BOTH,
): string | null {
  const applyingAs = applyingAsOf(form, businessId);
  const kind = applicantKindProblem(permitType ?? 'permit', applyingAs, allowed);
  if (kind !== null) return kind;
  if (applyingAs === 'business' && businessId === null) {
    return 'Choose the business this application is for, or apply as Residential / Private Individual.';
  }
  if (applyingAs === 'residential' && businessId !== null) {
    return 'A residential application is not filed for a business. Remove the business, or apply as Business.';
  }
  if (applyingAs === 'residential') {
    // An older app still asks "Do you own the property?"; a "No" is refused
    // with the rule rather than filed for someone who never asked.
    const owner = typeof form === 'object' && form !== null ? (form as Record<string, unknown>)['propertyOwner'] : undefined;
    if (typeof owner === 'object' && owner !== null && (owner as Record<string, unknown>)['isApplicant'] === false) {
      return 'You can apply only for your own property. If it belongs to someone else, they apply from their own account.';
    }
  }
  return null;
}
