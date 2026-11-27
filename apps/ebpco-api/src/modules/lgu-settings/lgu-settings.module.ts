import { Global, Module } from '@nestjs/common';

import { SQL_CLIENT } from '../../persistence/persistence.module';
import { SqlClient } from '../../persistence/sql-client';
import { AuditService } from '../compliance/application/audit.service';
import { ComplianceModule } from '../compliance/compliance.module';
import { MALWARE_SCANNER, OBJECT_STORE } from '../documents/documents.module';
import { MalwareScanner } from '../documents/domain/malware-scanner';
import { ObjectStore } from '../documents/domain/object-store';
import { LguSettingsService } from './application/lgu-settings.service';
import { PublicLguController, StaffLguSettingsController } from './transport/lgu-settings.controller';

/**
 * The LGU this deployment serves, as settings (docs/LGU-SETTINGS.md).
 *
 * Global: addresses, numbers, notices and emails all read it, from nearly
 * every module, and an import in each would only restate that.
 */
@Global()
@Module({
  imports: [ComplianceModule],
  controllers: [PublicLguController, StaffLguSettingsController],
  providers: [
    {
      provide: LguSettingsService,
      inject: [SQL_CLIENT, OBJECT_STORE, MALWARE_SCANNER, AuditService],
      useFactory: (db: SqlClient, store: ObjectStore, scanner: MalwareScanner, audit: AuditService) =>
        new LguSettingsService(db, { store, scanner, audit }),
    },
  ],
  exports: [LguSettingsService],
})
export class LguSettingsModule {}
