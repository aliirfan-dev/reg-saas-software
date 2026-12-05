-- An existing suspended term has no trustworthy pre-suspension state.
-- Keep it suspended until the administrator reviews and assigns new terms.
ALTER TABLE subscriptions ADD COLUMN suspended_from tenant_status
 CHECK(suspended_from IS NULL OR (status='suspended' AND suspended_from IN ('active','trial','past_due','grace_period')));
