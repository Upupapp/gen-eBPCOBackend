# Backfills 080/081 (standards round, 6 Dec 2026; eBPCO's 078/079): pre-check counts

Run these read-only queries on a copy of the database (or on the live one, read-only) BEFORE deploying
080/081, after the backup, ONCE PER TENANT: every table lives in the tenant's schema (`lgu_<slug>`), so
first `set search_path = lgu_<slug>, public;` (or qualify the tables). They say how many rows each step
will change, and how many it will leave for an officer. Nothing in 080/081 deletes a row; every 081 update
names what it changes in its WHERE clause, so a second run changes nothing, in any schema (tested in
`src/persistence/standards-backfill.spec.ts`).

What depends on the tenant's own places is not in the SQL: the barangay list is the configured LGU's
(`lgu_settings.psgc_code` in the national list, which ships beside the code). `npm run migrate` runs it for
each tenant after its migrations (`src/modules/lgu-settings/application/lgu-place-backfill.ts`, steps 5b, 6
and 7 below) and prints what it changed and what it left; it changes nothing on a second run, and skips a
tenant with no LGU set up (counting its applications without a site barangay). Tested per tenant, with
two LGUs' lists, in `lgu-place-backfill.spec.ts`.

## 080 (schema)

| Step | What it does | Pre-check |
|---|---|---|
| Date of birth -> DATE | Real days convert; anything else is kept in `date_of_birth_as_typed` and the date left empty | `select count(*) from applicants where date_of_birth is not null and (date_of_birth !~ '^\d{4}-\d{2}-\d{2}$' or to_char(to_date(date_of_birth,'YYYY-MM-DD'),'YYYY-MM-DD') <> date_of_birth);` (lists the rows an officer corrects) |
| Claim date issued -> DATE | Same, into `record_claims.date_issued_as_typed` | Same query on `record_claims.date_issued` |
| Key columns | Generated; not unique, so existing duplicates stay | Collisions: `select registration_number_key_expr, count(*) from (select upper(regexp_replace(registration_number,'[^A-Za-z0-9]','','g')) as registration_number_key_expr from businesses where archived_at is null) k group by 1 having count(*) > 1;` and the same for `generated_permits.permit_number` (where `archived_at is null`) and `payments.official_receipt_number` |
| businesses.street nullable | Placeholder streets become null in 081 | none |
| "Wholesale" out of the category check | Only if no business holds it; otherwise the check is left as it is | `select count(*) from businesses where category = 'Wholesale';` (0 = the check is narrowed) |
| Expired projects as Expired | One row in `lifecycle_statuses` | none |
| `applications.site_barangay` / `site_street` | New columns, empty; the barangay checks only "not blank" (the list is the tenant's) | none |

## 081 (data) and the per-tenant place step

| Step | Changes | Pre-check (rows changed / rows left for an officer) |
|---|---|---|
| 1. Names trimmed, spaces collapsed (casing untouched) | applicants first/middle/last | `select count(*) from applicants where first_name <> regexp_replace(trim(first_name),'\s+',' ','g') or last_name <> regexp_replace(trim(last_name),'\s+',' ','g') or middle_name is distinct from nullif(regexp_replace(trim(middle_name),'\s+',' ','g'),'');` |
| 2a. Suffix from the register | `holder_facts.suffix` copied to `applicants.suffix` (JSON keeps its copy) | `select count(*) from applicants where nullif(trim(holder_facts->>'suffix'),'') is not null;` |
| 2b. Suffix typed in the last name | "Dela Cruz Jr." -> last "Dela Cruz", suffix "Jr." | `select count(*) from applicants where last_name ~* '\s(jr|sr|ii|iii|iv|v)\.?$';` |
| 3. Mobiles to 09XXXXXXXXX | accounts, access_requests, permit_deliveries, holder_facts.mobile; the delivery check becomes `^09\d{9}$` | Changed: `select count(*) from accounts where mobile_number !~ '^09\d{9}$' and regexp_replace(mobile_number,'[^0-9]','','g') ~ '^(63|0)?9\d{9}$' and mobile_number ~ '^[0-9 ().+-]+$';` Left as typed: `select count(*) from accounts where mobile_number is not null and mobile_number !~ '^09\d{9}$' and not (regexp_replace(mobile_number,'[^0-9]','','g') ~ '^(63|0)?9\d{9}$' and mobile_number ~ '^[0-9 ().+-]+$');` (same two for `access_requests.mobile`, `permit_deliveries.recipient_mobile`, `applicants.holder_facts->>'mobile'`) |
| 4. Emails lower-cased | accounts/access_requests `email` set to `email_normalised` only where `lower(trim(email))` is that address; holder_facts.email lower-cased | `select count(*) from accounts where email <> email_normalised and lower(trim(email)) = email_normalised;` Left: `select count(*) from accounts where lower(trim(email)) <> email_normalised;` (expected 0) |
| 5. Businesses | name collapsed; placeholder street -> null; street collapsed | `select count(*) from businesses where lower(trim(street)) in ('not in the register','not provided','n/a','none','-','—');` |
| 5b. Business city/province (place step) | only the spelling of the LGU's own name and province ("SAN JOSE" -> "San Jose") | `select city, province, count(*) from businesses group by 1,2 order by 3 desc;` (any other city/province stays for an officer) |
| 6. Site barangay (place step) | `applications.site_barangay` only where the location names ONE of the tenant's barangays for sure ("Brgy. X" part, else exactly one part that is a barangay name) | After the deploy, left for an officer: printed by `npm run migrate` per tenant, or `select count(*) from applications where site_barangay is null and location is not null and btrim(location) <> '';` |
| 7. Delivery barangay spelling (place step) | deliveries inside the LGU use its list's spelling | `select city, barangay, count(*) from permit_deliveries group by 1, 2 order by 1, 2;` |
| 8. Imported amount in centavos | `form.imported.amountPaidCentavos` beside `amountPaid`, only for amounts with at most 2 decimals | Left (pesos only): `select count(*) from applications where jsonb_typeof(form->'imported'->'amountPaid') = 'number' and ((form->'imported'->>'amountPaid')::numeric * 100) <> trunc((form->'imported'->>'amountPaid')::numeric * 100);` |

Not backfilled (owner decisions pending): ALL-CAPS register names stay ALL-CAPS (ED-03); issued permits
(`generated_permits` and their owner snapshot) are never touched.
