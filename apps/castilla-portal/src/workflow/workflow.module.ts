import { Module } from '@nestjs/common';

import { ContentVersions } from '../http/cache';
import { SQL_CLIENT, SqlClient } from '../persistence/sql-client';
import { SearchIndexer } from '../search/search-indexer';
import { SearchModule } from '../search/search.module';
import { ConfirmationService } from './confirmation.service';
import { WorkflowController } from './workflow.controller';

@Module({
  imports: [SearchModule],
  controllers: [WorkflowController],
  providers: [{
    provide: ConfirmationService,
    // The cache and the search index are optional to the service only so the
    // older tests can build it bare. The running application must supply
    // both: without the cache a confirm or a revert expires no ETag, and
    // without the index a reverted value stays findable by search.
    inject: [SQL_CLIENT, ContentVersions, SearchIndexer],
    useFactory: (db: SqlClient, versions: ContentVersions, search: SearchIndexer) =>
      new ConfirmationService(db, () => new Date(), versions, search),
  }],
  exports: [ConfirmationService],
})
export class WorkflowModule {}
