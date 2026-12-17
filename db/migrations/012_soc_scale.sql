-- Records the point at which state of charge was corrected.
--
-- The BMS reports state of charge in whole percent. The gateway multiplied
-- it by 0.1 anyway, under a comment asking someone to check the scale
-- against the pack's own screen, which never happened. Every soc value
-- written before this migration is a tenth of the real figure.
--
-- Found on 17 December 2026 from two packs at once: jalgav2 held 52.6 Ah of
-- a 60.0 Ah pack and reported 8.7 %, and testing120 sat full at 3.34-3.35 V
-- per cell with remaining capacity equal to rated capacity and reported
-- 10 %. Firmware 1.3.5 drops the 0.1 and publishes schema 4;
-- lib/telemetry.ts scales anything older on the way in, so readings from
-- here on are right whatever firmware sent them.
--
-- As with 011, the old rows are not rewritten. readings has compressed
-- chunks, DML against them has to decompress first, TimescaleDB caps that
-- per transaction, and every migration here runs inside one. The attempt
-- in 011 took the dashboard down. See README.md, "State of charge", for the
-- per-chunk procedure if the history is ever worth correcting.
--
-- Note that soc is stored as real, so a corrected value is a plain
-- multiply -- unlike current, nothing about it is lossy or sign-dependent.
-- It is left alone for operational reasons, not arithmetic ones.

insert into data_notes (key, note)
values (
  'soc_scale_cutoff',
  'Readings written before this timestamp have soc at a tenth of the real '
  'value: the gateway applied a 0.1 scale to a figure the BMS already sends '
  'in whole percent. Multiply by 10 to read them. Rows after it are correct, '
  'whatever firmware sent them, because lib/telemetry.ts normalises schema 3 '
  'and below. History was not rewritten: the old chunks are compressed. See '
  'README.md, "State of charge".'
)
on conflict (key) do nothing;
