import type { Sql } from './confirmation.service';

/**
 * What confirming a field PUBLISHES.
 *
 * The public reads serve each entity's own columns — `office_contacts.value`,
 * `offices.head_name`, `officials.name`, `profile_fields.value` — behind the
 * `field_state` gate. Confirming used to open the gate and write nothing else,
 * so a citizen got whatever the column already held: the old draft, or a
 * personal mailbox withheld under the owner's ruling, never the value the
 * proposal named and the confirmer read. And a placeholder head, which has no
 * name in its column at all, could not be confirmed: the 005 trigger refused
 * the COMMIT and the route answered 500.
 *
 * So the value is written into the column the read serves, in the confirming
 * transaction. What the column held before goes into the audit row, which is
 * append-only: nothing is lost by the overwrite.
 *
 * Fields with no column of their own are left as they were. A permit's
 * 'record' is a judgement about the stored record, not a value; a page's
 * 'body' is written by the page editor (PUT /staff/pages), which supersedes any
 * open proposal about the words it replaces.
 */

export interface Refusal {
  readonly reason: string;
  readonly detail: string;
}

export interface Published {
  /**
   * What the public read served before the write. `undefined` when the field
   * has no column of its own, and the caller falls back to the value history.
   */
  readonly prior: string | null | undefined;
  /** 'withheld' when the value is a personal contact: stored, never served. */
  readonly state: 'confirmed' | 'withheld';
  /** Anything else the audit row should say about the write. */
  readonly note: string | null;
}

const CONTACT_FIELDS: readonly string[] = ['telephone', 'email', 'location', 'hours'];

/**
 * Office text written straight onto the office row. The column names come from
 * this map and never from the request.
 */
const OFFICE_TEXT: Readonly<Record<string, string>> = {
  aboutText: 'about_text',
  shortDescription: 'short_description',
};

/**
 * The owner's ruling (2026-08-30): personal contacts are withheld, institutional
 * ones published. A personal mailbox on a free provider is the case the data
 * actually has. The seeder and the confirmation workflow use this one test, so
 * a value cannot be withheld on the way in and published on the way through.
 */
export function isInstitutionalContact(value: string): boolean {
  return !/@gmail\.|@yahoo\.|@hotmail\./i.test(value);
}

/**
 * A head proposal: the name on the first line and, optionally, the position on
 * the second. One string because a proposal carries one value; two lines
 * because a name can contain a comma ('Roland A. Cortezano, RSW') and cannot
 * contain a line break.
 */
export function parseHead(value: string): { name: string; position: string | null } {
  const [first = '', ...rest] = value.split(/\r?\n/).map((line) => line.trim());
  const position = rest.filter((line) => line.length > 0).join(' ');
  return { name: first, position: position === '' ? null : position };
}

function headText(name: string, position: string | null): string {
  return position === null ? name : `${name}\n${position}`;
}

/**
 * Whether a proposal could ever be confirmed.
 *
 * Asked when the proposal is made, so a person gets a sentence instead of an
 * open proposal nobody can confirm (one open proposal per field means it would
 * block that field), and asked again inside the confirming transaction, in case
 * the record changed in between.
 */
export async function refusalFor(
  db: Sql, entityType: string, entityId: string, fieldName: string, value: string,
): Promise<Refusal | null> {
  if (entityType === 'office' && fieldName.startsWith('contact.')) {
    if (!CONTACT_FIELDS.includes(fieldName.slice('contact.'.length))) {
      return {
        reason: 'unknown-contact-field',
        detail: `An office contact is one of ${CONTACT_FIELDS.join(', ')}.`,
      };
    }
    const { rows } = await db.query<{ id: string }>(
      'select id from offices where id::text = $1', [entityId]);
    if (rows.length === 0) return noSuch('office', entityId);
    return null;
  }

  if (entityType === 'office' && fieldName === 'head') {
    const { rows } = await db.query<{ official_name: string | null; head_position: string | null }>(
      `select x.name as official_name, o.head_position
         from offices o left join officials x on x.id = o.head_official_id
        where o.id::text = $1`, [entityId]);
    const office = rows[0];
    if (office === undefined) return noSuch('office', entityId);

    const head = parseHead(value);
    if (head.name === '') {
      return { reason: 'head-needs-a-name', detail: 'Put the head’s name on the first line.' };
    }
    if (office.official_name !== null) {
      // One fact in one row: this office's head IS an elected official's
      // record, and a second copy of the name here is how the two drift.
      if (head.name !== office.official_name) {
        return {
          reason: 'head-is-an-official',
          detail: 'This office’s head is an elected official’s own record. Propose a change '
            + 'to that official’s name instead.',
        };
      }
      return null;
    }
    if (head.position === null && office.head_position === null) {
      return {
        reason: 'head-needs-a-position',
        detail: 'This office has no head on record yet, so the proposal must say the position '
          + 'too: the name on the first line and the position on the second.',
      };
    }
    return null;
  }

  if (entityType === 'profile' && fieldName === 'value') {
    const { rows } = await db.query<{ value: string; count: string | null }>(
      'select value, count from profile_fields where id::text = $1', [entityId]);
    const field = rows[0];
    if (field === undefined) return noSuch('profile field', entityId);
    // A magnitude's display value is RENDERED from its number and never parsed
    // back out of one (TAB 04). A new figure needs a new number, which this
    // workflow does not carry; confirming the published one is fine.
    if (field.count !== null && value !== field.value) {
      return {
        reason: 'magnitude-needs-its-number',
        detail: `This figure is published from a number, which renders as '${field.value}'. `
          + 'A different figure needs the number itself changed.',
      };
    }
    return null;
  }

  return null;
}

/**
 * Writes the confirmed value into the column the public read serves.
 *
 * Runs inside the confirming transaction, after `refusalFor` has passed in that
 * same transaction.
 */
export async function publishConfirmedValue(
  tx: Sql, entityType: string, entityId: string, fieldName: string, value: string,
): Promise<Published> {
  if (entityType === 'office' && fieldName.startsWith('contact.')) {
    const field = fieldName.slice('contact.'.length);
    const prior = await tx.query<{ value: string }>(
      'select value from office_contacts where office_id::text = $1 and field_name = $2',
      [entityId, field]);
    const institutional = isInstitutionalContact(value);
    await tx.query(
      `insert into office_contacts (office_id, field_name, value, is_institutional)
       values ($1::uuid, $2, $3, $4)
       on conflict (office_id, field_name)
       do update set value = excluded.value, is_institutional = excluded.is_institutional`,
      [entityId, field, value, institutional]);
    return {
      prior: prior.rows[0]?.value ?? null,
      state: institutional ? 'confirmed' : 'withheld',
      note: institutional ? null
        : 'withheld, not published: a personal mailbox (owner ruling 2026-08-30)',
    };
  }

  if (entityType === 'office' && fieldName === 'head') {
    const { rows } = await tx.query<{
      official_name: string | null; head_name: string | null;
      head_position: string | null; head_initials: string | null;
    }>(
      `select x.name as official_name, o.head_name, o.head_position, o.head_initials
         from offices o left join officials x on x.id = o.head_official_id
        where o.id::text = $1`, [entityId]);
    const office = rows[0];
    const prior = office === undefined ? null
      : office.official_name ?? (office.head_name === null
        ? null : headText(office.head_name, office.head_position));

    // An elected head is served from the official's record, which refusalFor
    // has already checked names the same person.
    if (office === undefined || office.official_name !== null) {
      return { prior, state: 'confirmed', note: null };
    }

    const head = parseHead(value);
    await tx.query(
      // Initials are authored for one person. A different name keeps none
      // rather than someone else's; the old ones are named in the audit row.
      `update offices
          set head_name = $2, head_position = $3,
              head_initials = case when head_name is distinct from $2
                                   then null else head_initials end
        where id::text = $1`,
      [entityId, head.name, head.position ?? office.head_position]);
    const dropped = office.head_name !== head.name ? office.head_initials : null;
    return {
      prior, state: 'confirmed',
      note: dropped === null ? null : `initials '${dropped}' left with the previous name`,
    };
  }

  const officeColumn = entityType === 'office' ? OFFICE_TEXT[fieldName] : undefined;
  if (officeColumn !== undefined) {
    const prior = await tx.query<{ value: string }>(
      `select ${officeColumn} as value from offices where id::text = $1`, [entityId]);
    await tx.query(`update offices set ${officeColumn} = $2 where id::text = $1`, [entityId, value]);
    return { prior: prior.rows[0]?.value ?? null, state: 'confirmed', note: null };
  }

  if (entityType === 'official' && fieldName === 'name') {
    const prior = await tx.query<{ name: string }>(
      'select name from officials where id::text = $1', [entityId]);
    await tx.query('update officials set name = $2 where id::text = $1', [entityId, value]);
    return { prior: prior.rows[0]?.name ?? null, state: 'confirmed', note: null };
  }

  if (entityType === 'profile' && fieldName === 'value') {
    const prior = await tx.query<{ value: string }>(
      'select value from profile_fields where id::text = $1', [entityId]);
    // A magnitude is only ever confirmed at the value its number renders to
    // (refusalFor), so writing it changes nothing and keeps the two agreeing.
    await tx.query(
      'update profile_fields set value = $2 where id::text = $1 and count is null',
      [entityId, value]);
    return { prior: prior.rows[0]?.value ?? null, state: 'confirmed', note: null };
  }

  return { prior: undefined, state: 'confirmed', note: null };
}

function noSuch(what: string, id: string): Refusal {
  return { reason: 'not-found', detail: `No ${what} has the id '${id}'.` };
}
