-- A setpoint write is not finished when the device says it sent the frame.
--
-- The BMS does not acknowledge a write on CAN. All the gateway can report is
-- that it put three bytes on the bus, which says nothing about whether the
-- BMS took them: a value out of its own range is dropped silently. But the
-- BMS broadcasts its configuration, so the value coming back is proof, and
-- it is the only proof available.
--
-- 'verifying' is the wait for that broadcast, between the gateway's
-- acknowledgement and the pack confirming the number.

alter table config_requests drop constraint config_requests_status_check;
alter table config_requests add constraint config_requests_status_check
  check (status in ('pending','sent','downloading','verifying','restarting','applied','rejected','timeout','failed'));

drop index config_requests_open;
create index config_requests_open on config_requests (status)
  where status in ('pending', 'sent', 'downloading', 'verifying', 'restarting');
