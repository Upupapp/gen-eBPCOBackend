import { Controller, Get, Header, HttpStatus, Req } from '@nestjs/common';

import { PollingRoute } from '../../../common/http/polling-route';
import { ProblemException, ProblemType } from '../../../common/problem/problem';
import type { AuthenticatedRequest } from '../../identity/transport/guards/authentication.guard';
import { ChangeCheckService, type ChangeCheck } from '../application/change-check.service';

/**
 * Has anything an open screen shows changed? Asked about once a second by the
 * Admin Portal (`/staff/changes`), and by the Citizen Portal and the app
 * (`/me/changes`); a screen refetches its data only when a fingerprint moves.
 *
 * Both answer `{ v, t }` and nothing else, with `private, no-store`: a cached
 * "nothing changed" is exactly the stale screen this exists to end.
 *
 * Neither is rate limited nor logged when it answers (`@PollingRoute()`), and
 * neither writes anything -- the guard's account lookup and one aggregate query
 * at most every half second per answer are the whole cost.
 */
@Controller()
export class ChangesController {
  constructor(private readonly changes: ChangeCheckService) {}

  /**
   * No scope beyond being staff, for the reason the officer's inbox gives: no
   * scope is held by every staff role, and every one of them has screens to
   * keep current. The global guard already refuses a non-staff caller on any
   * /staff path.
   */
  @Get('staff/changes')
  @PollingRoute()
  @Header('cache-control', 'private, no-store')
  staff(@Req() request: AuthenticatedRequest): Promise<ChangeCheck> {
    const caller = request.caller;
    if (caller === undefined || caller.kind !== 'staff') {
      // Unreachable through the guard. Kept because the inbox fingerprint is
      // read by account id, and a caller of the wrong kind would read the
      // wrong one.
      throw new ProblemException(
        ProblemType.forbidden, 'Not permitted', HttpStatus.FORBIDDEN, 'This route serves LGU staff.');
    }
    return this.changes.forStaff(caller.sub);
  }

  /** The signed-in citizen's own records, and only theirs: every fingerprint is scoped by their account id in SQL. */
  @Get('me/changes')
  @PollingRoute()
  @Header('cache-control', 'private, no-store')
  citizen(@Req() request: AuthenticatedRequest): Promise<ChangeCheck> {
    const caller = request.caller;
    if (caller === undefined) {
      throw new ProblemException(ProblemType.unauthorized, 'Authentication is required', HttpStatus.UNAUTHORIZED);
    }
    if (caller.kind !== 'applicant') {
      throw new ProblemException(
        ProblemType.forbidden, 'Not permitted', HttpStatus.FORBIDDEN,
        'This route serves citizens. The Admin Portal asks GET /staff/changes.');
    }
    return this.changes.forCitizen(caller.sub);
  }
}
