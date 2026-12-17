-- phase: expand
-- Older policies recorded only a handle. We cannot prove which account the owner intended from that string.
ALTER TABLE shares ADD COLUMN named_subjects jsonb CHECK (named_subjects IS NULL OR jsonb_typeof(named_subjects) = 'object');
-- Invalidate tickets and sessions issued by the old name-based policy. The immutable owner is still permitted.
UPDATE shares SET policy_version = policy_version + 1 WHERE mode = 'named' AND status = 'active';
