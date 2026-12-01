import { Module } from '@nestjs/common';

import { AppConfig, CONFIG } from '../../config/app-config';
import { BASE_SQL_CLIENT, TENANT_REGISTRY } from '../../persistence/persistence.module';
import { SqlClient } from '../../persistence/sql-client';
import { PasswordHasher } from '../identity/domain/password-hasher';
import { TenantRegistry } from '../tenancy/tenant-registry';
import { PlatformController, PLATFORM_SERVICE, PLATFORM_TOKENS, PlatformGuard } from './platform.controller';
import { MunicipalitiesController } from './municipalities.controller';
import { PlatformService } from './platform.service';
import { PlatformTokenService } from './platform-tokens';

/**
 * The provider's own console.
 *
 * It injects BASE_SQL_CLIENT rather than SQL_CLIENT, and that is the whole
 * point of the module: every other feature wants the tenant-scoped client,
 * because every other feature is about one municipality. This one is about the
 * registry of municipalities, which lives in `public` and must be read with no
 * tenant search path in front of it.
 *
 * The signing key is shared with the identity module because there is one
 * service and one secret. What separates a platform token from a staff token is
 * the JWT audience, which both verifiers pin -- see platform-tokens.ts.
 */
@Module({
  controllers: [PlatformController, MunicipalitiesController],
  providers: [
    PlatformGuard,
    {
      provide: PLATFORM_TOKENS,
      inject: [CONFIG],
      useFactory: (config: AppConfig): PlatformTokenService =>
        new PlatformTokenService(new TextEncoder().encode(config.JWT_SIGNING_KEY)),
    },
    {
      provide: PasswordHasher,
      inject: [CONFIG],
      useFactory: (config: AppConfig): PasswordHasher =>
        new PasswordHasher(undefined, config.PASSWORD_PEPPER),
    },
    {
      provide: PLATFORM_SERVICE,
      inject: [BASE_SQL_CLIENT, PasswordHasher, TENANT_REGISTRY],
      useFactory: (
        base: SqlClient, hasher: PasswordHasher, registry: TenantRegistry,
      ): PlatformService => new PlatformService(base, hasher, registry),
    },
  ],
  exports: [PLATFORM_SERVICE, PLATFORM_TOKENS],
})
export class PlatformModule {}
