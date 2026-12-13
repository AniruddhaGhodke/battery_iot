-- Records the point at which the current sign was corrected.
--
-- Bit 7 of the BMS status word is documented only as "Current polarity".
-- Firmware up to 1.3.3 read it as "discharging" and had it backwards, so
-- every reading written before this migration reports charge as negative
-- and discharge as positive. Firmware 1.3.4 reads the bit correctly and
-- publishes schema 3; lib/telemetry.ts negates anything still arriving on
-- schema 2 or below, so everything written from here on is correct.
--
-- WHY THIS DOES NOT REWRITE THE OLD ROWS
--
-- The first version of this migration ran
--   update readings set current = -current, power = -power;
-- and failed on the droplet with "tuple decompression limit exceeded by
-- operation". The readings hypertable's older chunks are compressed, and a
-- DML statement that touches them has to decompress the tuples first.
-- TimescaleDB caps that per transaction, and every migration here runs in
-- one transaction.
--
-- Lifting the cap (max_tuples_decompressed_per_dml_transaction = 0) would
-- work, but it would decompress the whole history into row storage inside a
-- single transaction, on a 1 vCPU / 1 GB droplet whose free disk is not
-- something a migration should gamble with. The first attempt already took
-- the dashboard down for several minutes; doing it harder is not the fix.
--
-- So the correction stops at the boundary: new data is right, old data is
-- not rewritten, and the cutoff is recorded here so anyone reading a chart
-- that spans it knows why the sign flips.
--
-- To correct the history later, see "Current sign" in README.md. It is a
-- per-chunk decompress/update/recompress run outside any transaction, done
-- deliberately with disk space checked first -- not a migration.

create table if not exists data_notes (
  key        text primary key,
  note       text        not null,
  recorded_at timestamptz not null default now()
);

insert into data_notes (key, note)
values (
  'current_polarity_cutoff',
  'Readings written before this timestamp have current and power inverted: '
  'charge is negative, discharge positive. Firmware up to 1.3.3 misread BMS '
  'status bit 7. Rows after it are correct, whatever firmware sent them, '
  'because lib/telemetry.ts normalises schema 2 and below. History was not '
  'rewritten: the old chunks are compressed. See README.md, "Current sign".'
)
on conflict (key) do nothing;
