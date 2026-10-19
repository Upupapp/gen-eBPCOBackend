-- 065: Business Permit is not an eBPCO service (owner ruling, 2026-10-19).
--
-- eBPCO is the Municipality's building permit and certificate of occupancy
-- system. A business permit (the Mayor's permit) is issued by the business
-- permits office, not by the Building Official. The type has been here since
-- 002 gave permit types a 'Business Permit' service domain, and 033 kept it
-- for an early client flow that no client has any more: no screen offers it
-- and no application was ever filed against it. A direct API call could still
-- file one.
--
-- Retired, not deleted, as 060 did for the BFP's two types: filing it is
-- refused, it leaves every list of offered types, and its row, checklist and
-- fee lines stay as history. A Super Admin can restore it from the Archive.

update permit_types set retired_at = coalesce(retired_at, now())
 where permit_type = 'Business Permit';
