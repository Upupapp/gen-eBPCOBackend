import { EvaluationStage } from './evaluation-stages';
import { ZONING_CLEARANCE, issuingTeamFor } from './teams';

/**
 * The issuing offices by name, as a permit prints them. The public website's
 * own (eBPCO-Website, permits.data.ts: OBO_OFFICE_NAME, ZONING_OFFICE_NAME),
 * so the permit and the page that describes it name the office alike.
 * Migration 072 wrote the same two into the permits generated without one.
 */
export const BUILDING_OFFICIAL_OFFICE = 'Office of the Building Official (Municipal Engineering Office)';
export const ZONING_OFFICE = 'Municipal Planning and Development Office (Zoning Administrator)';

/**
 * The office a permit of `permitType` names as its issuer when the officer
 * generating it names none (finding of 4 Nov 2026): the office that issues
 * the type (`issuingTeamFor`).
 */
export function issuingOfficeFor(permitType: string | null | undefined): string {
  return issuingTeamFor(permitType) === 'zoning' ? ZONING_OFFICE : BUILDING_OFFICIAL_OFFICE;
}

/**
 * The authority to issue a permit, as it applies to one application.
 *
 * The issuing steps -- the Final Approval stage, and every move that needs
 * `staff:approve` (approve, return or reject at For Approval, reject during
 * evaluation, generate the permit, restore a rejected application) -- belong
 * to the office that issues the permit type (`issuingTeamFor`). For every type
 * but the Zoning / Locational Clearance that is the Building Official, whose
 * accounts hold `staff:approve` and the Final Approval stage outright, so
 * nothing changes for them. For a zoning clearance it is the Zoning team: an
 * officer who decides the Zoning stage holds both for that application, and the
 * Building Official holds neither. A super admin keeps everything.
 *
 * Applied where authority is judged -- the lifecycle engine, the stage an
 * evaluator may decide, the permit route -- so the transition table itself
 * stays one table for every permit type.
 */

export const ISSUING_SCOPE = 'staff:approve';

/** A Zoning officer: an evaluator (`staff:evaluate`) who decides the Zoning stage. */
const decidesZoning = (scopes: readonly string[], held: readonly EvaluationStage[]): boolean =>
  scopes.includes('staff:evaluate') && held.includes('Zoning');

/**
 * A caller's scopes as they apply to an application of `permitType`. `held` is
 * the caller's evaluation stages (`evaluationStagesOf`): 'all' for a super admin.
 */
export function scopesForPermit(
  scopes: readonly string[], held: 'all' | readonly EvaluationStage[], permitType: string,
): readonly string[] {
  if (permitType !== ZONING_CLEARANCE || held === 'all') return scopes;
  const without = scopes.filter((scope) => scope !== ISSUING_SCOPE);
  return decidesZoning(scopes, held) ? [...without, ISSUING_SCOPE] : without;
}

/**
 * An evaluator's stages as they apply to an application of `permitType`. Only
 * asked of a caller already acting as an evaluator (`staff:evaluate`).
 */
export function stagesForPermit(
  held: 'all' | readonly EvaluationStage[], permitType: string,
): 'all' | readonly EvaluationStage[] {
  if (permitType !== ZONING_CLEARANCE || held === 'all') return held;
  const without = held.filter((stage) => stage !== 'Final Approval');
  return held.includes('Zoning') ? [...without, 'Final Approval'] : without;
}
