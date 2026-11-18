-- 075: a reversed or refunded payment no longer blocks paying again
-- (finding of 18 Nov 2026).
--
-- `payments_one_verified_idx` (007) allowed one VERIFIED payment per
-- application: `where verified_at is not null`. Migration 020 then made a
-- Reversed or Refunded payment keep its verified_at, deliberately -- it is the
-- evidence the money once moved. Together they meant that after a reversal
-- (the money never arrived, so the fee is still owed) or a refund (a revised
-- assessment changed the fee), no second payment could ever be verified on that
-- application: the index still counted the undone one.
--
-- The rule the index exists for is "only one payment settles an application",
-- and a payment settles it while it is Paid. So it is rebuilt on that.
--
-- Safe on live data: Paid implies verified_at is set (`settled_requires_verification`,
-- 020), so every row the new index covers was already covered by the old one,
-- which allowed at most one per application. No existing row can violate it.
-- Built before the old one is dropped, inside this migration's transaction, so
-- there is no moment with neither.
create unique index payments_one_paid_idx
  on payments (application_id) where status = 'Paid';

drop index payments_one_verified_idx;
