import { SqlClient } from '../../../persistence/sql-client';
import { normaliseOneBoxName } from '../../../common/standards/person-name';
import { normalisePhMobile } from '../../../common/standards/phone';
import { collapseText, foldText, textOrNull } from '../../../common/standards/text';
import { matchBarangay, type SitePlaces } from '../../businesses/site-address';
import { manilaDate } from '../../../common/standards/manila-date';
import { AuditService } from '../../compliance/application/audit.service';
import { Caller } from '../../applications/domain/application';
import { deepLinkFor, entryFor } from '../../notifications/domain/catalog';

/**
 * Permit delivery (migration 070, owner request 2026-11-03).
 *
 * The citizen chooses how to receive the permit: picked up at the office (no
 * row here, as before) or delivered by courier (a row). The owner's flow:
 * an officer hands it to a courier and records the courier and tracking
 * number; the citizen confirms they received it; that closes the delivery
 * and the application.
 *
 * Decided for now: chosen when applying and changeable until it is sent;
 * at the applicant's expense, paid to the courier on arrival (the LGU collects
 * nothing); the applicant's own address by default, any other allowed; never
 * confirmed, an officer closes it from the courier's proof of delivery seven
 * days after the courier delivered it.
 *
 * This service keeps the delivery record. The status moves are the
 * lifecycle's (Out for Delivery, Completed, Released, Ready for Release) and
 * are made by the routes after each step here, as release() is followed.
 */

export type DeliveryStatus = 'requested' | 'out-for-delivery' | 'delivered' | 'received' | 'closed' | 'returned';

export interface DeliveryAddress {
  readonly recipientName: string;
  readonly recipientMobile: string;
  readonly addressLine: string;
  readonly barangay: string;
  readonly city: string;
  readonly province: string;
  readonly postalCode?: string | null | undefined;
  readonly landmark?: string | null | undefined;
}

export interface DeliveryView extends DeliveryAddress {
  readonly status: DeliveryStatus;
  readonly requestedAt: string;
  readonly courier: string | null;
  readonly trackingNumber: string | null;
  readonly sentOn: string | null;
  readonly deliveredOn: string | null;
  readonly proofReference: string | null;
  readonly receivedAt: string | null;
  readonly closedAt: string | null;
  readonly closeNote: string | null;
  readonly returnedAt: string | null;
  readonly returnReason: string | null;
  /** The first day an officer may close it unconfirmed (seven days after the courier delivered it), or null. */
  readonly closableFrom: string | null;
}

export type DeliveryRefusal = {
  readonly ok: false;
  readonly reason: 'not-found' | 'invalid' | 'too-late' | 'not-delivery' | 'wrong-step' | 'too-early';
  readonly detail: string;
};

/** How long a delivered permit waits for the citizen's confirmation before an officer may close it. */
export const CONFIRMATION_WINDOW_DAYS = 7;

/** Where the choice can no longer change: the permit is with the courier, out, or the application is over. */
const PAST_CHOOSING = ['Out for Delivery', 'Released', 'Completed', 'Rejected', 'Cancelled', 'Expired'];


interface Row {
  status: DeliveryStatus; recipient_name: string; recipient_mobile: string; address_line: string;
  barangay: string; city: string; province: string; postal_code: string | null; landmark: string | null;
  requested_at: Date; courier: string | null; tracking_number: string | null; sent_on: string | null;
  sent_by: string | null; delivered_on: string | null; proof_reference: string | null; received_at: Date | null;
  closed_at: Date | null; close_note: string | null; returned_at: Date | null; return_reason: string | null;
}

const SELECT = `
  select status, recipient_name, recipient_mobile, address_line, barangay, city, province, postal_code, landmark,
         requested_at, courier, tracking_number, to_char(sent_on, 'YYYY-MM-DD') as sent_on, sent_by,
         to_char(delivered_on, 'YYYY-MM-DD') as delivered_on, proof_reference, received_at, closed_at, close_note,
         returned_at, return_reason
    from permit_deliveries`;

const addDays = (date: string, days: number): string => {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};

function view(row: Row): DeliveryView {
  return {
    status: row.status,
    recipientName: row.recipient_name, recipientMobile: row.recipient_mobile, addressLine: row.address_line,
    barangay: row.barangay, city: row.city, province: row.province, postalCode: row.postal_code, landmark: row.landmark,
    requestedAt: row.requested_at.toISOString(),
    courier: row.courier, trackingNumber: row.tracking_number, sentOn: row.sent_on,
    deliveredOn: row.delivered_on, proofReference: row.proof_reference,
    receivedAt: row.received_at?.toISOString() ?? null,
    closedAt: row.closed_at?.toISOString() ?? null, closeNote: row.close_note,
    returnedAt: row.returned_at?.toISOString() ?? null, returnReason: row.return_reason,
    closableFrom: row.status === 'delivered' && row.delivered_on !== null
      ? addDays(row.delivered_on, CONFIRMATION_WINDOW_DAYS) : null,
  };
}

/** The LGU's own name in any case or spacing, with or without "Municipality of"/"City of": the delivery stays in town. */
function inTheLgu(city: string | null | undefined, places: SitePlaces | undefined): places is SitePlaces {
  if (places === undefined || places.city === '') return false;
  const bare = (value: string): string => foldText(value).replace(/^(municipalityof|cityof)/u, '').replace(/city$/u, '');
  return bare(city ?? '') === bare(places.city);
}

/**
 * Why an address cannot be used, in the citizen's words, or null. `places`:
 * the configured LGU's (site-address.ts sitePlaces), when there is one.
 */
export function addressProblem(address: DeliveryAddress, places?: SitePlaces): string | null {
  const blank = (value: string | null | undefined): boolean => (value ?? '').trim() === '';
  if ((address.recipientName ?? '').trim().length < 2) return 'Give the name of whoever will receive the permit.';
  // Any way a Philippine mobile is written (ED-09); stored as 09XXXXXXXXX.
  if (normalisePhMobile(address.recipientMobile) === null) {
    return 'Give a mobile number the courier can call, like 0917 123 4567.';
  }
  if ((address.addressLine ?? '').trim().length < 3) return 'Give the house number and street, or the purok.';
  if (blank(address.barangay) || blank(address.city) || blank(address.province)) {
    return 'Give the barangay, city or municipality, and province.';
  }
  // Inside the LGU the barangay is one of its own (ED-15); elsewhere it is
  // whatever the citizen's own address says.
  if (inTheLgu(address.city, places) && matchBarangay(places.barangays, address.barangay) === null) {
    return `Choose the barangay from the list of ${places.city}'s barangays.`;
  }
  if (!blank(address.postalCode) && !/^[0-9]{4}$/.test(address.postalCode!.trim())) {
    return 'A Philippine ZIP code is four digits.';
  }
  return null;
}

export class DeliveryService {
  private readonly audit: AuditService;

  constructor(
    private readonly db: SqlClient,
    private readonly clock: () => Date = () => new Date(),
    audit?: AuditService,
  ) {
    this.audit = audit ?? new AuditService(db, clock);
  }

  async of(applicationId: string, tx: SqlClient = this.db): Promise<DeliveryView | null> {
    const { rows } = await tx.query<Row>(`${SELECT} where application_id = $1`, [applicationId]);
    return rows[0] === undefined ? null : view(rows[0]);
  }

  /**
   * Pick up, or delivery to this address -- the citizen's choice, or an
   * officer's on their behalf. Changeable until the permit is with the courier.
   */
  async choose(options: {
    applicationId: string; actor: Caller; receiveBy: 'pickup' | 'delivery'; address: DeliveryAddress | null;
    /** The configured LGU's places, so a delivery inside it names one of its barangays. */
    places?: SitePlaces;
  }): Promise<{ ok: true; delivery: DeliveryView | null } | DeliveryRefusal> {
    const { applicationId, actor, receiveBy } = options;
    if (receiveBy === 'delivery') {
      if (options.address === null) return { ok: false, reason: 'invalid', detail: 'Give the delivery address.' };
      const problem = addressProblem(options.address, options.places);
      if (problem !== null) return { ok: false, reason: 'invalid', detail: problem };
    }
    return this.db.transaction(async (tx) => {
      const app = await tx.query<{ lifecycle_status: string; account_id: string }>(
        `select a.lifecycle_status, ap.account_id from applications a join applicants ap on ap.id = a.applicant_id
          where a.id = $1 for update of a`, [applicationId]);
      const row = app.rows[0];
      if (row === undefined || (actor.kind === 'applicant' && row.account_id !== actor.accountId)) {
        return { ok: false, reason: 'not-found', detail: 'No such application.' };
      }
      const current = await this.of(applicationId, tx);
      if (PAST_CHOOSING.includes(row.lifecycle_status)
          || (current !== null && current.status !== 'requested' && current.status !== 'returned')) {
        return {
          ok: false, reason: 'too-late',
          detail: 'The permit has already left the office, so how it reaches you can no longer change.',
        };
      }
      if (receiveBy === 'pickup') {
        if (current !== null) await tx.query('delete from permit_deliveries where application_id = $1', [applicationId]);
      } else {
        const a = options.address!;
        await tx.query(
          `insert into permit_deliveries (application_id, status, recipient_name, recipient_mobile, address_line,
                                          barangay, city, province, postal_code, landmark, requested_at, updated_at)
           values ($1,'requested',$2,$3,$4,$5,$6,$7,$8,$9,$10,$10)
           on conflict (application_id) do update
             set status = 'requested', recipient_name = excluded.recipient_name,
                 recipient_mobile = excluded.recipient_mobile, address_line = excluded.address_line,
                 barangay = excluded.barangay, city = excluded.city, province = excluded.province,
                 postal_code = excluded.postal_code, landmark = excluded.landmark, updated_at = excluded.updated_at`,
          // Standards round (6 Dec 2026): the recipient's name through the
          // one-box name normaliser (ED-06), the mobile as 09XXXXXXXXX (ED-09;
          // migration 081 holds the column to that shape), a barangay of the
          // LGU in its list's spelling (ED-15), spaces collapsed everywhere.
          [applicationId, normaliseOneBoxName(a.recipientName), normalisePhMobile(a.recipientMobile),
           collapseText(a.addressLine),
           inTheLgu(a.city, options.places)
             ? matchBarangay(options.places.barangays, a.barangay) ?? collapseText(a.barangay)
             : collapseText(a.barangay),
           collapseText(a.city), collapseText(a.province), a.postalCode?.trim() || null,
           textOrNull(a.landmark), this.clock()],
        );
      }
      await this.audit.append({
        action: receiveBy === 'delivery' ? 'delivery.requested' : 'delivery.pickup-chosen',
        subjectType: 'application', subjectId: applicationId, outcome: 'allowed',
        actorAccountId: actor.accountId, actorRole: actor.kind,
        afterState: receiveBy === 'delivery'
          ? { city: options.address!.city.trim(), province: options.address!.province.trim() } : { receiveBy },
      }, tx);
      return { ok: true, delivery: await this.of(applicationId, tx) };
    });
  }

  /** Step 2: handed to the courier, with the tracking number the citizen will see. */
  async dispatch(options: {
    applicationId: string; officer: Caller; courier: string; trackingNumber: string; sentOn: string | null;
  }): Promise<{ ok: true; delivery: DeliveryView; undo: () => Promise<void> } | DeliveryRefusal> {
    const courier = options.courier.trim();
    const tracking = options.trackingNumber.trim();
    if (courier.length < 2 || tracking.length < 3) {
      return { ok: false, reason: 'invalid', detail: 'Record the courier and the tracking number: the applicant follows the parcel with them.' };
    }
    const today = manilaDate(this.clock());
    const sentOn = options.sentOn ?? today;
    if (sentOn > today) return { ok: false, reason: 'invalid', detail: 'The date sent cannot be in the future.' };
    return this.db.transaction(async (tx) => {
      const app = await tx.query<{ lifecycle_status: string }>(
        'select lifecycle_status from applications where id = $1 for update', [options.applicationId]);
      const status = app.rows[0]?.lifecycle_status;
      if (status === undefined) return { ok: false, reason: 'not-found', detail: 'No such application.' };
      if (status !== 'Permit Generated' && status !== 'Ready for Release') {
        return { ok: false, reason: 'wrong-step', detail: `This application is ${status}: a permit is sent once it is generated.` };
      }
      const before = await this.of(options.applicationId, tx);
      if (before === null) {
        return { ok: false, reason: 'not-delivery', detail: 'The applicant chose to pick this permit up. Release it at the counter.' };
      }
      if (before.status !== 'requested' && before.status !== 'returned') {
        return { ok: false, reason: 'wrong-step', detail: 'This permit is already with a courier.' };
      }
      await tx.query(
        `update permit_deliveries
            set status = 'out-for-delivery', courier = $2, tracking_number = $3, sent_on = $4, sent_at = $5,
                sent_by = $6, delivered_on = null, delivered_recorded_by = null, proof_reference = null,
                returned_at = null, returned_by = null, return_reason = null, updated_at = $5
          where application_id = $1`,
        [options.applicationId, courier, tracking, sentOn, this.clock(), options.officer.accountId],
      );
      // The release record the confirmation will complete; where to claim it
      // does not apply to a permit that travels to the applicant.
      await tx.query(
        `insert into permit_releases (application_id, status, claim_location, office_hours)
         values ($1, 'Ready for Release', 'Delivered by courier', 'Not applicable: delivered by courier')
         on conflict (application_id) do nothing`,
        [options.applicationId],
      );
      await this.audit.append({
        action: 'delivery.dispatched', subjectType: 'application', subjectId: options.applicationId,
        outcome: 'allowed', actorAccountId: options.officer.accountId, actorRole: 'staff',
        afterState: { courier, trackingNumber: tracking, sentOn },
      }, tx);
      const delivery = (await this.of(options.applicationId, tx))!;
      // Put back as it was if the status move after this is refused.
      const undo = async (): Promise<void> => {
        await this.db.query(
          `update permit_deliveries set status = $2, courier = $3, tracking_number = $4, sent_on = $5, sent_at = null,
                  sent_by = null, updated_at = $6 where application_id = $1`,
          [options.applicationId, before.status, before.courier, before.trackingNumber, before.sentOn, this.clock()]);
      };
      return { ok: true, delivery, undo };
    });
  }

  /** The courier says it arrived: the citizen is asked to confirm. */
  async markDelivered(options: {
    applicationId: string; officer: Caller; deliveredOn: string | null; proofReference: string | null;
  }): Promise<{ ok: true; delivery: DeliveryView } | DeliveryRefusal> {
    const today = manilaDate(this.clock());
    const deliveredOn = options.deliveredOn ?? today;
    return this.db.transaction(async (tx) => {
      const current = await this.of(options.applicationId, tx);
      if (current === null) return { ok: false, reason: 'not-delivery', detail: 'This permit is not being delivered.' };
      if (current.status !== 'out-for-delivery') {
        return { ok: false, reason: 'wrong-step', detail: 'Only a permit with the courier can be marked delivered.' };
      }
      if (deliveredOn > today || (current.sentOn !== null && deliveredOn < current.sentOn)) {
        return { ok: false, reason: 'invalid', detail: 'The delivery date must be between the date sent and today.' };
      }
      await tx.query(
        `update permit_deliveries set status = 'delivered', delivered_on = $2, delivered_recorded_by = $3,
                proof_reference = $4, updated_at = $5 where application_id = $1`,
        [options.applicationId, deliveredOn, options.officer.accountId, options.proofReference?.trim() || null, this.clock()]);
      await this.audit.append({
        action: 'delivery.delivered', subjectType: 'application', subjectId: options.applicationId,
        outcome: 'allowed', actorAccountId: options.officer.accountId, actorRole: 'staff',
        afterState: { deliveredOn, proofReference: options.proofReference?.trim() || null },
      }, tx);
      await this.notify(tx, options.applicationId, 'permit-delivered', null);
      return { ok: true, delivery: (await this.of(options.applicationId, tx))! };
    });
  }

  /**
   * Step 3: the citizen confirms they received it. Records the release (to
   * the recipient, by the officer who sent it, today); the route then closes
   * the application.
   */
  async confirmReceived(options: { applicationId: string; accountId: string }):
    Promise<{ ok: true; delivery: DeliveryView } | DeliveryRefusal> {
    return this.db.transaction(async (tx) => {
      const app = await tx.query<{ lifecycle_status: string; account_id: string }>(
        `select a.lifecycle_status, ap.account_id from applications a join applicants ap on ap.id = a.applicant_id
          where a.id = $1 for update of a`, [options.applicationId]);
      const row = app.rows[0];
      if (row === undefined || row.account_id !== options.accountId) {
        return { ok: false, reason: 'not-found', detail: 'No such application.' };
      }
      const current = await this.of(options.applicationId, tx);
      if (current === null) return { ok: false, reason: 'not-delivery', detail: 'This permit is not being delivered.' };
      if (current.status !== 'out-for-delivery' && current.status !== 'delivered') {
        return { ok: false, reason: 'wrong-step', detail: current.status === 'received' || current.status === 'closed'
          ? 'This delivery is already closed.' : 'This permit has not been sent yet.' };
      }
      const now = this.clock();
      await this.recordRelease(tx, options.applicationId, current, now);
      await tx.query(
        `update permit_deliveries set status = 'received', received_at = $2,
                delivered_on = coalesce(delivered_on, $3), updated_at = $2 where application_id = $1`,
        [options.applicationId, now, manilaDate(now)]);
      await this.audit.append({
        action: 'delivery.received', subjectType: 'application', subjectId: options.applicationId,
        outcome: 'allowed', actorAccountId: options.accountId, actorRole: 'applicant', afterState: {},
      }, tx);
      return { ok: true, delivery: (await this.of(options.applicationId, tx))! };
    });
  }

  /**
   * Never confirmed: an officer closes it from the courier's proof of
   * delivery, once the citizen has had seven days to confirm.
   */
  async close(options: { applicationId: string; officer: Caller; note: string }):
    Promise<{ ok: true; delivery: DeliveryView } | DeliveryRefusal> {
    const note = options.note.trim();
    if (note.length < 5) {
      return { ok: false, reason: 'invalid', detail: 'Say what shows it was delivered (the courier’s proof of delivery).' };
    }
    return this.db.transaction(async (tx) => {
      const current = await this.of(options.applicationId, tx);
      if (current === null) return { ok: false, reason: 'not-delivery', detail: 'This permit is not being delivered.' };
      if (current.status !== 'delivered') {
        return { ok: false, reason: 'wrong-step', detail: 'Mark it delivered first, from the courier’s tracking.' };
      }
      if (manilaDate(this.clock()) < current.closableFrom!) {
        return {
          ok: false, reason: 'too-early',
          detail: `The applicant has until ${current.closableFrom} to confirm they received it. Close it from then if they do not.`,
        };
      }
      const now = this.clock();
      await this.recordRelease(tx, options.applicationId, current, new Date(`${current.deliveredOn}T12:00:00+08:00`));
      await tx.query(
        `update permit_deliveries set status = 'closed', closed_at = $2, closed_by = $3, close_note = $4, updated_at = $2
          where application_id = $1`,
        [options.applicationId, now, options.officer.accountId, note]);
      await this.audit.append({
        action: 'delivery.closed', subjectType: 'application', subjectId: options.applicationId,
        outcome: 'allowed', actorAccountId: options.officer.accountId, actorRole: 'staff', afterState: { note },
      }, tx);
      return { ok: true, delivery: (await this.of(options.applicationId, tx))! };
    });
  }

  /**
   * The courier could not deliver it and brought it back: claimable at the
   * office (where and when, as for a pick-up), or sent again if the citizen
   * asks for delivery once more.
   */
  async returned(options: {
    applicationId: string; officer: Caller; reason: string;
    claimLocation: string; officeHours: string; bringWithYou: readonly string[];
  }): Promise<{ ok: true; delivery: DeliveryView } | DeliveryRefusal> {
    if (options.reason.trim().length < 5) {
      return { ok: false, reason: 'invalid', detail: 'Say why the courier brought it back.' };
    }
    if (options.claimLocation.trim() === '' || options.officeHours.trim() === '') {
      return { ok: false, reason: 'invalid', detail: 'Say where and when the applicant can claim it instead.' };
    }
    return this.db.transaction(async (tx) => {
      const current = await this.of(options.applicationId, tx);
      if (current === null) return { ok: false, reason: 'not-delivery', detail: 'This permit is not being delivered.' };
      if (current.status !== 'out-for-delivery' && current.status !== 'delivered') {
        return { ok: false, reason: 'wrong-step', detail: 'Only a permit with the courier can come back.' };
      }
      const now = this.clock();
      await tx.query(
        `update permit_deliveries set status = 'returned', returned_at = $2, returned_by = $3, return_reason = $4,
                updated_at = $2 where application_id = $1`,
        [options.applicationId, now, options.officer.accountId, options.reason.trim()]);
      await tx.query(
        `update permit_releases set claim_location = $2, office_hours = $3, bring_with_you = $4
          where application_id = $1 and released_at is null`,
        [options.applicationId, options.claimLocation.trim(), options.officeHours.trim(),
         options.bringWithYou.map((b) => b.trim()).filter((b) => b !== '')]);
      await this.audit.append({
        action: 'delivery.returned', subjectType: 'application', subjectId: options.applicationId,
        outcome: 'allowed', actorAccountId: options.officer.accountId, actorRole: 'staff',
        afterState: { reason: options.reason.trim() },
      }, tx);
      return { ok: true, delivery: (await this.of(options.applicationId, tx))! };
    });
  }

  /** The citizen is told the permit is on its way, with the courier and the tracking number. */
  async notifyDispatched(applicationId: string, delivery: DeliveryView): Promise<void> {
    await this.notify(this.db, applicationId, 'out-for-delivery',
      `Courier: ${delivery.courier}. Tracking no.: ${delivery.trackingNumber}.`);
  }

  private async notify(tx: SqlClient, applicationId: string, type: string, extra: string | null): Promise<void> {
    const entry = entryFor(type);
    if (entry === undefined) return;
    await tx.query(
      `insert into notifications (account_id, type, application_id, title, body, deep_link)
       select ap.account_id, $2, a.id, $3, $4, $5
         from applications a join applicants ap on ap.id = a.applicant_id where a.id = $1`,
      [applicationId, type, entry.title, extra === null ? entry.body : `${entry.body} ${extra}`,
       deepLinkFor(entry, applicationId)]);
  }

  /** The permit_releases row a delivery completes: released to the recipient, by the officer who sent it. */
  private async recordRelease(tx: SqlClient, applicationId: string, delivery: DeliveryView, at: Date): Promise<void> {
    const sentBy = await tx.query<{ sent_by: string }>(
      'select sent_by from permit_deliveries where application_id = $1', [applicationId]);
    await tx.query(
      `update permit_releases
          set status = 'Released', method = 'Courier Delivery', claimant_name = $2, releasing_officer = $3,
              released_at = $4, authorization_reference = $5
        where application_id = $1 and released_at is null`,
      [applicationId, delivery.recipientName, sentBy.rows[0]!.sent_by, at,
       `${delivery.courier} tracking no. ${delivery.trackingNumber}`]);
  }
}
