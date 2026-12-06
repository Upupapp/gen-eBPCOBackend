import { Module } from '@nestjs/common';
import { IdentityModule } from '../identity/identity.module';
import { RegistrationVerificationService } from '../identity/application/registration-verification.service';

import { SQL_CLIENT } from '../../persistence/persistence.module';
import { SqlClient } from '../../persistence/sql-client';
import { CalendarRepository, CachingCalendarRepository, SqlCalendarRepository }
  from '../compliance/application/calendar.repository';
import { PaymentsModule } from '../payments/payments.module';
import { PermitsModule } from '../permits/permits.module';
import { DocumentsModule } from '../documents/documents.module';
import { EvaluationService } from './application/evaluation.service';
import { LifecycleModule } from './lifecycle.module';
import { ApplicantQueryService } from './application/applicant-query.service';
import { InstructionResponseService } from './application/instruction-response.service';
import { SubmissionService } from './application/submission.service';
import { RecordsService } from './application/records.service';
import { NotesService } from './application/notes.service';
import { StaffQueueService } from './application/staff-queue.service';
import { StaffActionsController } from './transport/staff-actions.controller';
import { ApplicantApplicationsController } from './transport/applicant-applications.controller';
import { ApplicantWriteController } from './transport/applicant-write.controller';
import { StaffApplicationsController } from './transport/staff-applications.controller';
import { RequirementsService } from './application/requirements.service';
import { RequirementsController } from './transport/requirements.controller';
import { StaffEvaluationsController } from './transport/staff-evaluations.controller';
import { ReportsController } from '../compliance/transport/reports.controller';
import { CALENDAR_REPOSITORY } from '../compliance/application/calendar.repository';
import { WorkflowConfigService } from './application/workflow-config.service';
import { WorkflowController } from './transport/workflow.controller';
import { PublicPermitsController } from './transport/public-permits.controller';
import { PublicStatusMapController } from './transport/public-status-map.controller';
import { StaffNotificationService } from '../notifications/application/staff-notification.service';
import { NotificationsModule } from '../notifications/notifications.module';
import { StepGuard } from './application/step-guard';
import { TeamService } from './application/team.service';
import { ArchiveService } from './application/archive.service';
import { StaffTeamsController } from './transport/staff-teams.controller';
import { RecordImportService } from './application/record-import.service';
import { RecordHolderService } from './application/record-holder.service';
import { CitizenRecordsController, StaffRecordsController } from './transport/records.controller';
import { CitizenDeliveryController, StaffDeliveryController } from './transport/delivery.controller';
import { GcashController } from './transport/gcash.controller';

// Re-exported where it used to be declared, so callers that reach for it here
// keep working. It now lives beside the port -- see calendar.repository.ts for
// why a token in a module is a cycle waiting to resolve to undefined.
export { CALENDAR_REPOSITORY };

/**
 * The application lifecycle, and the officer's view of it.
 *
 * The calendar repository is provided here rather than constructed inside the
 * queue service so that both this module and the compliance report read the
 * same instance — one cache, one answer about whether a given day was a working
 * day. Two caches would eventually disagree during the minutes after a
 * proclamation is loaded, and the disagreement would be about whether an LGU
 * met a statutory deadline.
 */
@Module({
  imports: [PaymentsModule, PermitsModule, NotificationsModule, DocumentsModule, LifecycleModule, IdentityModule],
  providers: [
    {
      provide: CALENDAR_REPOSITORY,
      inject: [SQL_CLIENT],
      useFactory: (db: SqlClient): CalendarRepository =>
        new CachingCalendarRepository(new SqlCalendarRepository(db)),
    },
    {
      provide: ApplicantQueryService,
      inject: [SQL_CLIENT, CALENDAR_REPOSITORY],
      useFactory: (db: SqlClient, calendars: CalendarRepository) =>
        new ApplicantQueryService(db, calendars),
    },
    {
      provide: InstructionResponseService,
      inject: [SQL_CLIENT],
      useFactory: (db: SqlClient) => new InstructionResponseService(db),
    },
    {
      provide: WorkflowConfigService,
      inject: [SQL_CLIENT, StaffNotificationService],
      useFactory: (db: SqlClient, staffNotices: StaffNotificationService) =>
        new WorkflowConfigService(db, () => new Date(), undefined, staffNotices),
    },
    {
      provide: RequirementsService,
      inject: [SQL_CLIENT],
      useFactory: (db: SqlClient) => new RequirementsService(db),
    },
    {
      provide: RecordsService,
      inject: [SQL_CLIENT],
      useFactory: (db: SqlClient) => new RecordsService(db),
    },
    {
      provide: NotesService,
      inject: [SQL_CLIENT],
      useFactory: (db: SqlClient) => new NotesService(db),
    },
    {
      provide: SubmissionService,
      inject: [SQL_CLIENT, RegistrationVerificationService],
      useFactory: (db: SqlClient, verification: RegistrationVerificationService) =>
        new SubmissionService(db, undefined, undefined, undefined, verification),
    },
    {
      provide: StaffQueueService,
      inject: [SQL_CLIENT, CALENDAR_REPOSITORY, EvaluationService],
      useFactory: (db: SqlClient, calendars: CalendarRepository, evaluations: EvaluationService) =>
        new StaffQueueService(db, calendars, evaluations),
    },
    {
      provide: EvaluationService,
      // The module's StaffNotificationService, so a passed stage that reaches
      // nobody is logged the way a transition's notice is.
      inject: [SQL_CLIENT, StaffNotificationService],
      useFactory: (db: SqlClient, staffNotices: StaffNotificationService) =>
        new EvaluationService(db, undefined, undefined, staffNotices),
    },
    {
      provide: StepGuard,
      inject: [SQL_CLIENT],
      useFactory: (db: SqlClient) => new StepGuard(db),
    },
    {
      provide: TeamService,
      inject: [SQL_CLIENT],
      useFactory: (db: SqlClient) => new TeamService(db),
    },
    {
      provide: ArchiveService,
      inject: [SQL_CLIENT],
      useFactory: (db: SqlClient) => new ArchiveService(db),
    },
    // Records before eBPCO (migration 069).
    {
      provide: RecordImportService,
      inject: [SQL_CLIENT],
      useFactory: (db: SqlClient) => new RecordImportService(db),
    },
    {
      provide: RecordHolderService,
      inject: [SQL_CLIENT],
      useFactory: (db: SqlClient) => new RecordHolderService(db),
    },
  ],
  controllers: [
    ApplicantApplicationsController, ApplicantWriteController,
    StaffApplicationsController, StaffActionsController, RequirementsController,
    StaffEvaluationsController,
    WorkflowController,
    PublicPermitsController,
    PublicStatusMapController,
    // Compliance code, registered here because the calendar token it needs is
    // provided by this module. Moving the token would mean ComplianceModule
    // importing ApplicationsModule, and ComplianceModule is @Global and already
    // imported by identity — a cycle for the sake of tidier filing.
    ReportsController,
    StaffTeamsController,
    StaffRecordsController, CitizenRecordsController,
    StaffDeliveryController, CitizenDeliveryController,
    // GCash (migration 071): the payment methods, and the checkout.
    GcashController,
  ],
  exports: [StaffQueueService, EvaluationService, StepGuard, CALENDAR_REPOSITORY],
})
export class ApplicationsModule {}
