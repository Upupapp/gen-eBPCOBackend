import { Module } from '@nestjs/common';

import { SQL_CLIENT } from '../../persistence/persistence.module';
import { SqlClient } from '../../persistence/sql-client';
import { AssessmentService } from './application/assessment.service';
import { PaymentService } from './application/payment.service';
import { StaffPaymentsController } from './transport/staff-payments.controller';
import { AssessmentWorkflowService } from './application/assessment-workflow.service';
import { StaffAssessmentsController } from './transport/staff-assessments.controller';
import { FeeConfigService } from './application/fee-config.service';
import { StaffFeeConfigController } from './transport/staff-fee-config.controller';
import { AppConfig, CONFIG } from '../../config/app-config';
import { GcashService } from './application/gcash.service';
import { gcashProviderFor } from './application/gcash-provider';
import { StepGuard } from '../applications/application/step-guard';
import { LifecycleService } from '../applications/application/lifecycle.service';

/**
 * Orders of Payment, and proof that money arrived.
 *
 * The SqlClient is provided to the controller directly for the queue read
 * only. That is a deliberate, narrow exception: the queue is a projection for
 * one screen with no rule attached to it, and inventing a service whose sole
 * method is one SELECT adds a layer without adding a decision. Anything that
 * decides something goes through PaymentService, where the separation-of-duty
 * rule lives.
 */
@Module({
  providers: [
    {
      provide: FeeConfigService,
      inject: [SQL_CLIENT],
      useFactory: (db: SqlClient) => new FeeConfigService(db),
    },
    {
      provide: AssessmentWorkflowService,
      inject: [SQL_CLIENT, AssessmentService],
      useFactory: (db: SqlClient, assessments: AssessmentService) =>
        new AssessmentWorkflowService(db, () => new Date(), () => assessments.schedules()),
    },
    {
      provide: AssessmentService,
      inject: [SQL_CLIENT],
      useFactory: (db: SqlClient) => new AssessmentService(db),
    },
    // LifecycleService from LifecycleModule (@Global()), as the controllers
    // here take it: a reversal or refund moves its application back to
    // awaiting payment in its own transaction (migration 076), and this
    // instance carries the staff notices the module wires in.
    {
      provide: PaymentService,
      inject: [SQL_CLIENT, LifecycleService],
      useFactory: (db: SqlClient, lifecycle: LifecycleService) =>
        new PaymentService(db, () => new Date(), undefined, lifecycle),
    },
    // The owner's team/step rule (2026-09-29), for the cashier's and the
    // assessors' acts. Provided here rather than imported from
    // ApplicationsModule, which imports this module: the reverse import would
    // be circular. It holds no state, so a second instance changes nothing.
    {
      provide: StepGuard,
      inject: [SQL_CLIENT],
      useFactory: (db: SqlClient) => new StepGuard(db),
    },
    // GCash (migration 071): the provider GCASH_PROVIDER names, or none.
    {
      provide: GcashService,
      inject: [SQL_CLIENT, CONFIG],
      useFactory: (db: SqlClient, config: AppConfig) => new GcashService(db, gcashProviderFor(config)),
    },
  ],
  controllers: [StaffAssessmentsController, StaffFeeConfigController, StaffPaymentsController],
  exports: [AssessmentService, PaymentService, GcashService],
})
export class PaymentsModule {}
