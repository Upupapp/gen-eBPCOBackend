import { Controller, Get, Inject } from '@nestjs/common';

import { Public } from '../identity/transport/guards/public.decorator';
import { PLATFORM_SERVICE } from './platform.controller';
import { PlatformService } from './platform.service';

export interface PublicMunicipality {
  readonly slug: string;
  readonly name: string;
}

/**
 * The municipalities a citizen can choose from.
 *
 * ── Why this is public, and why it is thin ──────────────────────────────
 *
 * The mobile app is one build in one store listing serving every LGU, so on
 * first launch it has to ask which municipality the person is applying to.
 * There is nothing to authenticate with at that point -- the account lives
 * inside a tenant's schema, and which schema is exactly the question -- so this
 * endpoint cannot require a token.
 *
 * What it exposes is deliberately almost nothing: the subdomain label and the
 * municipality's name. Which LGUs run eBPCO is not a secret -- their citizens
 * have to be able to find them, and a permit issued by one carries its name --
 * but plan, term dates, staff counts and application volumes are commercial
 * facts about the provider's customers and stay behind `/platform/*`.
 *
 * Only `active` tenants appear. A suspended one is not a choice a citizen
 * should be offered: picking it would lead to a portal that refuses them, which
 * reads as the app being broken rather than as a billing matter between two
 * organisations they are not party to.
 *
 * `/municipalities` is tenant-free, like `/platform/*`: it is the question that
 * comes BEFORE a tenant is known, so resolving one first would be circular.
 */
@Public()
@Controller('municipalities')
export class MunicipalitiesController {
  constructor(@Inject(PLATFORM_SERVICE) private readonly platform: PlatformService) {}

  @Get()
  async list(): Promise<PublicMunicipality[]> {
    const all = await this.platform.tenants();
    return all
      .filter((tenant) => tenant.status === 'active')
      .map((tenant) => ({ slug: tenant.slug, name: tenant.displayName }));
  }
}
