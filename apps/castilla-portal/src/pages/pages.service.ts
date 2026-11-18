import { Inject, Injectable } from '@nestjs/common';

import { audit } from '../audit/audit';
import { ContentVersions } from '../http/cache';
import { inTransaction } from '../persistence/transaction';
import { SQL_CLIENT, SqlClient } from '../persistence/sql-client';

export interface PageEdit {
  readonly title: string;
  readonly body: string;
  readonly isPlaceholder: boolean;
}

export type EditResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string };

/**
 * Replacing a page's text, keeping what it said before.
 *
 * NOT exposed over HTTP — staff authentication is TAB 11, and the same argument
 * as the announcements lifecycle applies: an unauthenticated route that rewrites
 * a municipality's privacy policy is not a feature awaiting a guard.
 */
@Injectable()
export class PagesService {
  constructor(
    @Inject(SQL_CLIENT) private readonly db: SqlClient,
    private readonly versions?: ContentVersions,
  ) {}

  async replace(key: string, edit: PageEdit, author: string): Promise<EditResult> {
    if (author.trim() === '') return { ok: false, reason: 'author-required' };
    if (edit.body.trim() === '') return { ok: false, reason: 'body-required' };

    const replaced = await inTransaction(this.db, async (tx) => {
      // Read under a row lock, so two editors saving at once archive each
      // other's words in turn rather than both archiving the same text.
      const { rows } = await tx.query<{
        title: string; body: string; is_placeholder: boolean;
        source_note: string | null; updated_at: Date;
      }>(
        `select title, body, is_placeholder, source_note, updated_at
           from content_pages where key = $1 for update`, [key]);
      const current = rows[0];
      if (current === undefined) return false;

      // The archived text is credited to whoever WROTE it, at the time it was
      // written — not to the editor replacing it, now. The writer is the last
      // edit whose new text is this text (the audit trail is append-only, so
      // that answer cannot have been edited since); text no edit wrote came
      // from the portal's source, which the page's source note names.
      const writer = await tx.query<{ actor: string }>(
        `select actor from audit_log
          where entity_type = 'page' and entity_id = $1 and action = 'page-replaced'
            and new_value = $2
          order by at desc, id desc limit 1`, [key, current.body]);
      const writtenBy = writer.rows[0]?.actor ?? current.source_note ?? 'portal seed';

      // The prior text is archived BEFORE the update, so an interruption
      // between the two statements loses the edit rather than the history —
      // and the transaction means neither happens alone.
      await tx.query(
        `insert into content_page_revisions (key, title, body, is_placeholder, author,
                                             recorded_at)
         values ($1,$2,$3,$4,$5,$6)`,
        [key, current.title, current.body, current.is_placeholder, writtenBy,
         current.updated_at],
      );
      await tx.query(
        `update content_pages
            set title = $2, body = $3, is_placeholder = $4, updated_at = now()
          where key = $1`,
        [key, edit.title, edit.body, edit.isPlaceholder],
      );

      // Replacing the text invalidates whatever sourcing the old text had. The
      // page returns to pending until someone confirms the NEW words, which is
      // the same rule the seeder follows: never auto-confirm.
      await tx.query(
        `update field_state set state = 'pending', updated_at = now()
          where entity_type = 'page' and entity_id = $1 and field_name = 'body'`, [key]);

      // And a proposal still open about the OLD words is about words that are
      // gone. Confirming it would mark the new, unsourced text confirmed on
      // the strength of a source somebody read for the old.
      await tx.query(
        `update proposals set status = 'superseded', decided_by = $2, decided_at = now()
          where entity_type = 'page' and entity_id = $1 and field_name = 'body'
            and status = 'open'`, [key, author]);

      await audit(tx, {
        actor: author, action: 'page-replaced', entityType: 'page', entityId: key,
        fieldName: 'body', priorValue: current.body, newValue: edit.body,
        detail: 'returned to pending: the new words are unsourced',
      });
      return true;
    });
    if (!replaced) return { ok: false, reason: 'no-such-page' };

    this.versions?.bump('pages', `page:${key}`);
    return { ok: true };
  }
}
