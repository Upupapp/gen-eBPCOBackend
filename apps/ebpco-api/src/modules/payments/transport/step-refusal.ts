import { HttpStatus } from '@nestjs/common';

import { ProblemException, ProblemType } from '../../../common/problem/problem';
import { StepCheck } from '../../applications/application/step-guard';

/**
 * A `StepGuard` refusal as HTTP, answered exactly as the applications module's
 * own stage actions answer it (`stepRefused` in staff-teams.controller.ts), so
 * the Admin Portal reads a cashier's or assessor's refusal the same way as an
 * evaluator's: 404 for no such application, otherwise 403 with the reason as
 * an extension member.
 *
 * Kept here rather than imported from that controller file: importing a
 * controller module from this one would tie the two modules' load order
 * together, and ApplicationsModule already imports PaymentsModule.
 */
export function refuseStep(check: Exclude<StepCheck, { ok: true }>): never {
  if (check.reason === 'not-found') throw ProblemException.notFound(check.detail);
  throw new ProblemException(
    ProblemType.forbidden,
    check.reason === 'assigned-to-other' ? 'Assigned to someone else' : check.reason === 'view-only' ? 'View only' : 'Not your stage',
    HttpStatus.FORBIDDEN, check.detail, undefined, { reason: check.reason },
  );
}
