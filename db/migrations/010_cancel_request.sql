-- Giving up on a request that is going nowhere.
--
-- Until now the only way out of an open request was to wait for its timeout,
-- or to restart ingest. Neither is an answer when a pack is offline and a
-- command is sitting in the broker's queue for it.
--
-- 'cancelled' is deliberately its own status rather than reusing 'failed'.
-- Failed means the pack tried and could not; cancelled means a person
-- stopped waiting. They need to read differently, because cancelling does
-- NOT recall a command the pack has already been handed — it only stops the
-- server expecting an answer.

alter table config_requests drop constraint config_requests_status_check;
alter table config_requests add constraint config_requests_status_check
  check (status in ('pending','sent','downloading','verifying','restarting',
                    'applied','rejected','timeout','failed','cancelled'));
