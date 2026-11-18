-- 077: citizen notices start going out by email (EmailDeliveryService), and
-- nothing queued before this goes out at all.
--
-- Until now the dispatch job planned an email attempt for every notice
-- (E-9: email is the record of notice) and sent none of them, because no mail
-- provider was wired to it. Those attempts sat at 'queued'. On the live server
-- that is well over a hundred, some for real business owners, about
-- applications that have long since moved on. Sending them now would deliver
-- weeks-old news ("Order of Payment ready" for a fee already paid) to people
-- who never asked for it. So they are set aside, not sent and not deleted
-- (archive only): each row stays, says it was skipped, and says why.

-- ── A status for "planned, deliberately not sent" ─────────────────────────
-- 'failed' would be wrong: nothing was tried, and nothing went wrong. The
-- sender also uses it for an email it will not send by rule -- an address the
-- citizen never verified, a category they switched off.
alter table notification_deliveries drop constraint notification_deliveries_status_check;
alter table notification_deliveries add constraint notification_deliveries_status_check
  check (status in ('queued', 'sent', 'failed', 'deferred', 'skipped'));

-- ── When the attempt was planned ──────────────────────────────────────────
-- Left NULL on every row that exists now and defaulted for every row planned
-- from here on, so "planned after email sending started" is a column the
-- sender can require, not a guess from a status: the email sender only ever
-- picks rows where this is set.
alter table notification_deliveries add column planned_at timestamptz;
alter table notification_deliveries alter column planned_at set default now();

-- ── The backlog ───────────────────────────────────────────────────────────
-- Every email attempt still waiting. 'deferred' too, although email is never
-- held for quiet hours today: anything waiting is backlog. Sent and failed
-- rows are history and stay as they are. SMS is untouched: it has no
-- provider, and its rows say so by staying queued.
update notification_deliveries
   set status = 'skipped',
       failure_detail = 'queued before email sending started'
 where channel = 'email'
   and status in ('queued', 'deferred');
