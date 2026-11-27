import { SqlClient } from '../../../persistence/sql-client';
import { manilaReferenceInstant, manilaYearOf } from '../../applications/domain/references';
import { LguSettings } from '../domain/lgu';
import { formatNumber } from '../domain/number-format';

/**
 * Issuing the office's numbers: the counter from the database, the text from
 * the LGU's format (number-format.ts). Each counter is one statement, so two
 * officers acting at the same moment are never handed the same number; call
 * these inside the transaction that records the number, so a refused act
 * issues none.
 *
 * The counters (`document_number_sequences`) are per series and per year, as
 * they always were: a changed format applies to numbers issued after it, and
 * the series carries on.
 */

async function nextInSeries(tx: SqlClient, series: string, year: number): Promise<number> {
  const issued = await tx.query<{ last_issued: number | string }>(
    `insert into document_number_sequences (series, year, last_issued)
     values ($1, $2, 1)
     on conflict (series, year)
       do update set last_issued = document_number_sequences.last_issued + 1
     returning last_issued`,
    [series, year],
  );
  return Number(issued.rows[0]?.last_issued ?? 1);
}

/** A permit's number: counted per national prefix (BP, EP, FSEC …), in the Philippine year. */
export async function nextPermitNumber(
  tx: SqlClient, settings: LguSettings, prefix: string, at: Date,
): Promise<string> {
  const year = manilaYearOf(at);
  const seq = await nextInSeries(tx, prefix, year);
  return formatNumber(settings.numberFormats.permit, { prefix, lgu: settings.shortCode, year, seq });
}

/** An Order of Payment's number, from the 'OP' series. */
export async function nextOrderOfPaymentNumber(tx: SqlClient, settings: LguSettings, at: Date): Promise<string> {
  const year = manilaYearOf(at);
  const seq = await nextInSeries(tx, 'OP', year);
  return formatNumber(settings.numberFormats.orderOfPayment, { lgu: settings.shortCode, year, seq });
}

/**
 * An application's official number, issued when it is filed (references.ts),
 * from the 'APP' series through migration 079's next_application_counter.
 */
export async function nextApplicationReference(tx: SqlClient, settings: LguSettings, at: Date): Promise<string> {
  const issued = await tx.query<{ n: number | string }>(
    `select next_application_counter(${manilaReferenceInstant('$1')}) as n`, [at],
  );
  return formatNumber(settings.numberFormats.application, {
    lgu: settings.shortCode, year: manilaYearOf(at), seq: Number(issued.rows[0]?.n ?? 1),
  });
}
