-- phase: expand
-- A share or a webhook address that stops being open lets its webhooks' payloads go in the very statement that closes
-- it (W3-RIGHTS-04): every close path (the owner, a party ending, staff after a report, the deadline sweep, and any
-- later one) gets this from the database, even when the code's own cleanup after the close fails or never runs.
-- A webhook never handed over is dropped; one whose handoff was admitted (attempt_until, migrations/0021) and every
-- delivered one keep only their payload-free row (method, event id, arrival, status), so an answer still on its way
-- leaves a true receipt. No clock is read here: dropping those rows once their attempt is over stays with
-- hooks.retire() and the sweep. Erasing an account deletes its shares, and their webhooks go with them (ON DELETE CASCADE).
CREATE OR REPLACE FUNCTION connect_hook_close() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_TABLE_NAME = 'shares' THEN
        DELETE FROM hook_requests r USING share_hooks h
         WHERE h.id = r.hook_id AND h.share_id = NEW.id AND r.delivered_at IS NULL AND r.attempt_until IS NULL;
        UPDATE hook_requests r SET body = ''::bytea, headers = '[]'::jsonb FROM share_hooks h
         WHERE h.id = r.hook_id AND h.share_id = NEW.id AND (r.body <> ''::bytea OR r.headers <> '[]'::jsonb);
    ELSE
        DELETE FROM hook_requests WHERE hook_id = NEW.id AND delivered_at IS NULL AND attempt_until IS NULL;
        UPDATE hook_requests SET body = ''::bytea, headers = '[]'::jsonb
         WHERE hook_id = NEW.id AND (body <> ''::bytea OR headers <> '[]'::jsonb);
    END IF;
    RETURN NULL;
END
$$;

DROP TRIGGER IF EXISTS shares_close_hooks ON shares;
CREATE TRIGGER shares_close_hooks
    AFTER UPDATE OF status ON shares
    FOR EACH ROW WHEN (NEW.status IS DISTINCT FROM 'active') EXECUTE FUNCTION connect_hook_close();

DROP TRIGGER IF EXISTS share_hooks_close ON share_hooks;
CREATE TRIGGER share_hooks_close
    AFTER UPDATE OF status ON share_hooks
    FOR EACH ROW WHEN (NEW.status IS DISTINCT FROM 'active') EXECUTE FUNCTION connect_hook_close();
