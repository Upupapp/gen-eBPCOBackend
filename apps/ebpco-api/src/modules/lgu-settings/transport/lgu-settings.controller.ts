import {
  Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, Put, Query, Req, Res,
} from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import { z } from 'zod';

import { UploadRoute } from '../../../common/http/upload-route';
import { ProblemException, ProblemType } from '../../../common/problem/problem';
import type { AuthenticatedRequest } from '../../identity/transport/guards/authentication.guard';
import { Public, RequireScopes } from '../../identity/transport/guards/public.decorator';
import { FileSlot, LguSettingsService } from '../application/lgu-settings.service';
import { officialNameOf } from '../domain/lgu';
import { isFormKey } from '../domain/settings';
import { regionNames } from '../../places/national-list';
import { isCurrentVersion, publicLguView, staffLguView } from './lgu-view';

/**
 * The LGU's settings over HTTP (docs/LGU-SETTINGS.md).
 *
 * Public: what every client reads to show the right name, seal, colours,
 * barangays and forms — before anyone signs in, so the sign-in screen itself
 * can carry them. Cached for 60 seconds; a file whose URL carries the `v` it
 * was published under is kept for good, since a new file is a new `v`.
 *
 * Staff: an administrator's Settings page (`staff:administer`), and the
 * national list it chooses the LGU from.
 */

const PUBLIC_CACHE = 'public, max-age=60';
const FOREVER = 'public, max-age=31536000, immutable';

const fileBody = z.object({
  fileName: z.string().min(1).max(255),
  // Bounds the body before decoding; the real limits are on the decoded bytes.
  contentBase64: z.string().min(1).max(15_000_000),
}).strict();

function parse<T>(schema: z.ZodType<T>, body: unknown): T {
  const result = schema.safeParse(body);
  if (!result.success) {
    throw ProblemException.validation(result.error.issues.map((issue) => ({
      pointer: `/${issue.path.join('/')}`, message: issue.message,
    })));
  }
  return result.data;
}

function decode(contentBase64: string): Buffer {
  const bytes = Buffer.from(contentBase64, 'base64');
  if (bytes.length === 0) {
    throw ProblemException.validation([{ pointer: '/contentBase64', message: 'could not be decoded as base64' }]);
  }
  return bytes;
}

function formSlot(key: string): FileSlot {
  if (!isFormKey(key)) {
    throw ProblemException.notFound(`"${key}" is not one of the forms an LGU uploads.`);
  }
  return `form:${key}`;
}

function actorOf(request: AuthenticatedRequest): string {
  const caller = request.caller;
  if (caller === undefined) {
    throw new ProblemException(ProblemType.unauthorized, 'Authentication is required', HttpStatus.UNAUTHORIZED);
  }
  return caller.sub;
}

@Controller('lgu')
export class PublicLguController {
  constructor(private readonly settings: LguSettingsService) {}

  @Public()
  @Get()
  async lgu(@Res({ passthrough: true }) reply: FastifyReply): Promise<Record<string, unknown>> {
    void reply.header('cache-control', PUBLIC_CACHE);
    return publicLguView(await this.settings.current());
  }

  /** The configured LGU's barangays, sorted by name; empty before an LGU is set. */
  @Public()
  @Get('barangays')
  async barangays(@Res({ passthrough: true }) reply: FastifyReply): Promise<{ code: string; name: string }[]> {
    void reply.header('cache-control', PUBLIC_CACHE);
    const settings = await this.settings.current();
    return settings.lgu === null ? [] : [...this.settings.nationalList.barangays(settings.lgu.psgcCode)];
  }

  @Public()
  @Get('seal')
  seal(@Query('v') v: string | undefined, @Res({ passthrough: true }) reply: FastifyReply): Promise<Buffer> {
    return this.serve('seal', v, reply, 'No seal has been set.');
  }

  @Public()
  @Get('photo')
  photo(@Query('v') v: string | undefined, @Res({ passthrough: true }) reply: FastifyReply): Promise<Buffer> {
    return this.serve('photo', v, reply, 'No photo has been set.');
  }

  @Public()
  @Get('forms/:key')
  form(
    @Param('key') key: string, @Query('v') v: string | undefined, @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<Buffer> {
    return this.serve(formSlot(key), v, reply, `No "${key}" form has been uploaded.`);
  }

  /**
   * The bytes, `inline`: each was checked to be a real PNG, JPEG or PDF when it
   * was uploaded, and `nosniff` stands. `cross-origin` because the portals
   * show the seal and photo from another host as an <img>.
   */
  private async serve(slot: FileSlot, v: string | undefined, reply: FastifyReply, missing: string): Promise<Buffer> {
    const file = await this.settings.fileBytes(slot);
    if (file === null) throw ProblemException.notFound(missing);
    const name = slot.startsWith('form:') ? `${slot.slice(5).replace(/[^A-Za-z0-9() -]+/g, '-')}.pdf` : null;
    void reply
      .header('content-type', file.contentType)
      .header('content-disposition', name === null ? 'inline' : `inline; filename="${name}"`)
      .header('x-content-type-options', 'nosniff')
      .header('cross-origin-resource-policy', 'cross-origin')
      .header('cache-control', isCurrentVersion(file, v) ? FOREVER : PUBLIC_CACHE);
    return file.bytes;
  }
}

@Controller('staff')
export class StaffLguSettingsController {
  constructor(private readonly settings: LguSettingsService) {}

  @Get('settings/lgu')
  @RequireScopes('staff:administer')
  async read(): Promise<Record<string, unknown>> {
    return staffLguView(await this.settings.current());
  }

  /** Replaces every editable field at once. 422, with a pointer per field, when a value is refused. */
  @Put('settings/lgu')
  @RequireScopes('staff:administer')
  async replace(@Req() request: AuthenticatedRequest, @Body() body: unknown): Promise<Record<string, unknown>> {
    return staffLguView(await this.settings.replace(body ?? {}, actorOf(request)));
  }

  @Put('settings/lgu/seal')
  @RequireScopes('staff:administer')
  @UploadRoute()
  putSeal(@Req() request: AuthenticatedRequest, @Body() body: unknown): Promise<Record<string, unknown>> {
    return this.put('seal', request, body);
  }

  @Delete('settings/lgu/seal')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequireScopes('staff:administer')
  async removeSeal(@Req() request: AuthenticatedRequest): Promise<void> {
    await this.settings.removeFile('seal', actorOf(request));
  }

  @Put('settings/lgu/photo')
  @RequireScopes('staff:administer')
  @UploadRoute()
  putPhoto(@Req() request: AuthenticatedRequest, @Body() body: unknown): Promise<Record<string, unknown>> {
    return this.put('photo', request, body);
  }

  @Delete('settings/lgu/photo')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequireScopes('staff:administer')
  async removePhoto(@Req() request: AuthenticatedRequest): Promise<void> {
    await this.settings.removeFile('photo', actorOf(request));
  }

  @Put('settings/lgu/forms/:key')
  @RequireScopes('staff:administer')
  @UploadRoute()
  putForm(
    @Req() request: AuthenticatedRequest, @Param('key') key: string, @Body() body: unknown,
  ): Promise<Record<string, unknown>> {
    return this.put(formSlot(key), request, body);
  }

  @Delete('settings/lgu/forms/:key')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequireScopes('staff:administer')
  async removeForm(@Req() request: AuthenticatedRequest, @Param('key') key: string): Promise<void> {
    await this.settings.removeFile(formSlot(key), actorOf(request));
  }

  // ── The national list, for choosing the LGU ──────────────────────────

  @Get('places/regions')
  @RequireScopes('staff:administer')
  regions(): { code: string; name: string; short: string }[] {
    return this.settings.nationalList.regions().map((region) => ({ code: region.code, ...regionNames(region) }));
  }

  @Get('places/provinces')
  @RequireScopes('staff:administer')
  provinces(@Query('region') region: string | undefined): { code: string; name: string; regionCode: string }[] {
    return [...this.settings.nationalList.provinces(blankToUndefined(region))];
  }

  @Get('places/lgus')
  @RequireScopes('staff:administer')
  lgus(@Query('province') province: string | undefined): Record<string, unknown>[] {
    return this.settings.nationalList.lgus(blankToUndefined(province)).map((lgu) => ({
      code: lgu.code,
      name: lgu.name,
      kind: lgu.kind,
      officialName: officialNameOf(lgu.name, lgu.kind),
      provinceCode: lgu.provinceCode,
      regionCode: lgu.regionCode,
    }));
  }

  @Get('places/barangays')
  @RequireScopes('staff:administer')
  barangays(@Query('lgu') lgu: string | undefined): { code: string; name: string }[] {
    const code = blankToUndefined(lgu);
    if (code === undefined) {
      throw ProblemException.validation([{ pointer: '/lgu', message: 'name the city or municipality: ?lgu=<PSGC code>' }]);
    }
    if (this.settings.nationalList.lgu(code) === null) {
      throw ProblemException.notFound(`${code} is not a city or municipality in the national list.`);
    }
    return [...this.settings.nationalList.barangays(code)];
  }

  private async put(slot: FileSlot, request: AuthenticatedRequest, body: unknown): Promise<Record<string, unknown>> {
    const actor = actorOf(request);
    const input = parse(fileBody, body);
    const outcome = await this.settings.putFile(slot, decode(input.contentBase64), input.fileName, actor);
    if (!outcome.ok) {
      if (outcome.reason === 'infected') {
        throw new ProblemException(
          ProblemType.unprocessable, 'A precondition is unmet', HttpStatus.UNPROCESSABLE_ENTITY, outcome.detail,
        );
      }
      throw ProblemException.validation([{ pointer: '/contentBase64', message: outcome.detail }]);
    }
    return staffLguView(await this.settings.current());
  }
}

function blankToUndefined(value: string | undefined): string | undefined {
  return value === undefined || value.trim() === '' ? undefined : value.trim();
}
