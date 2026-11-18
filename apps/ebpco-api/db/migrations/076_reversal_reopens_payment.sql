-- 076: a payment reversed or refunded before the permit puts the application
-- back to awaiting payment (follow-up to the payment fix of 18 Nov 2026, 075).
--
-- Since 075 a Reversed or Refunded payment no longer counts as paid, and the
-- fee can be paid again. But nothing moved the application: one reversed at
-- Payment Verified, For Approval or Approved stayed there, with no Paid
-- payment, so it could be neither approved nor issued (both need
-- 'payment-verified') and the citizen was never asked to pay again.
--
-- Three moves back to Assessed, where the Order of Payment is still in force
-- and paying again is the citizen's own move (Assessed -> Payment Submitted).
-- Made by `PaymentService.undo` in the same transaction as the reversal or
-- refund, under the cashier's own scope, and only when NO payment on the
-- application is Paid (the precondition 'no-paid-payment'): with one still
-- Paid the fee is settled and the citizen must not be asked to pay twice.
-- Nothing past Approved: once a permit is generated a payment cannot be
-- reversed or refunded at all (PaymentService.undo refuses it).
--
-- No `notifies`: the reversal writes its own notice, "payment reversed" or
-- "payment refunded", since one move serves both and they mean opposite
-- things about where the money is (the same arrangement as the delivery
-- moves of 070). Ordinals after 070's 900-904, as `TRANSITIONS` lists them.
--
-- `on conflict do nothing`: the transitions are editable (D-5, 029), and a
-- deployment whose officers already added one of these edges keeps their
-- rule rather than failing the deploy.
insert into lifecycle_transitions
  (from_status, to_status, ordinal, actors, requires_scope, preconditions, notifies)
values
  ('Payment Verified', 'Assessed', 905, array['staff'], 'staff:verify-payment', array['no-paid-payment'], null),
  ('For Approval',     'Assessed', 906, array['staff'], 'staff:verify-payment', array['no-paid-payment'], null),
  ('Approved',         'Assessed', 907, array['staff'], 'staff:verify-payment', array['no-paid-payment'], null)
on conflict (from_status, to_status) do nothing;

-- What the citizen is told: the two catalog types (catalog 27 -> 29).
insert into notification_types (type, category, requires_action, server_generated) values
  ('payment-reversed', 'payments', true, true),
  ('payment-refunded', 'payments', true, true)
on conflict (type) do nothing;
