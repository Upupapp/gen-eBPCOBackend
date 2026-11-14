import { Module } from '@nestjs/common';

import { SQL_CLIENT } from '../../persistence/persistence.module';
import { SqlClient } from '../../persistence/sql-client';
import { ChangeCheckService } from './application/change-check.service';
import { ChangesController } from './transport/changes.controller';

/**
 * Live updates: the "has anything changed?" checks every open screen polls
 * (GET /staff/changes, GET /me/changes).
 *
 * One service instance for the process, so its half-second answers are shared
 * by every request this container serves.
 */
@Module({
  controllers: [ChangesController],
  providers: [
    {
      provide: ChangeCheckService,
      inject: [SQL_CLIENT],
      useFactory: (db: SqlClient) => new ChangeCheckService(db),
    },
  ],
})
export class ChangesModule {}
