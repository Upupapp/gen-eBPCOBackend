import { Controller, Get, HttpCode, HttpStatus } from '@nestjs/common';

import { CHOICE_LABELS, STATUS_COLOURS, STATUS_MAP } from '../../../common/standards/status-map';
import { Public } from '../../identity/transport/guards/public.decorator';

/**
 * The one key -> label -> colour map per status family (ED-33), and the
 * one pick-up / delivery key list with its labels (ED-17), for the
 * Admin Portal, the Citizen portal and the app alike. Public and static: it
 * holds no data about anyone, only how a status reads.
 */
@Controller('public/status-map')
export class PublicStatusMapController {
  @Public()
  @Get()
  @HttpCode(HttpStatus.OK)
  statusMap(): Record<string, unknown> {
    return { colours: STATUS_COLOURS, families: STATUS_MAP, choices: CHOICE_LABELS };
  }
}
