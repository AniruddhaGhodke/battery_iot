-- Corrects the sign of every current and power reading recorded before
-- firmware 1.3.4.
--
-- Bit 7 of the BMS status word is documented only as "Current polarity".
-- Firmware up to 1.3.3 read it as "discharging" and had it backwards, so
-- every row written until 13 December 2026 reports charge as negative and
-- discharge as positive. Firmware 1.3.4 reads the bit correctly and
-- publishes schema 3; lib/telemetry.ts negates anything still arriving on
-- schema 2 or below. This migration fixes what is already stored.
--
-- Every row in the table at this point predates the fix, so every row is
-- flipped. There is no schema column on readings to filter by, and there
-- does not need to be: ingest applies its migrations before it consumes
-- its first message, so no corrected row can exist yet.
--
-- power is voltage * current and carries the same error.
--
-- This runs once. Applying it twice would silently undo it, which is what
-- schema_migrations is for -- do not re-run it by hand.

update readings
set
  current = case when current = 0 then 0 else -current end,
  power   = case when power   = 0 then 0 else -power   end
where current is not null
   or power is not null;

-- readings_1h and readings_1d are continuous aggregates over the rows just
-- changed, and their materialised buckets still hold the old signs. Their
-- min/max columns also swap places under negation, so an in-place UPDATE of
-- the aggregates would be wrong -- they have to be recomputed from raw.
--
-- refresh_continuous_aggregate() cannot run inside a transaction and every
-- migration here runs in one, so the refresh is a deploy step, not part of
-- this file. After this migration has applied, run:
--
--   CALL refresh_continuous_aggregate('readings_1h', NULL, NULL);
--   CALL refresh_continuous_aggregate('readings_1d', NULL, NULL);
--
-- Until that is done, charts drawn from the hourly and daily roll-ups keep
-- the old sign while live readings show the new one. Both views are
-- materialized_only = false, so the most recent buckets are computed from
-- raw on read and will already be correct; it is the older buckets that
-- need the refresh.
