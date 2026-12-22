-- phase: expand
-- A webhook is admitted only if its address is open, its share is open and the share's deadline has not passed at the
-- moment its transaction commits (W3-RIGHTS-04). The check is deferred to COMMIT and reads the database's clock there,
-- the clock the share's deadline is set and swept by (server/shares.js). A refusal aborts the commit, so the row, the
-- address's counter and the outbox event roll back together, and receive() answers 404 or 410 instead of 202.
-- Rows already written are never checked again; only a new waiting webhook is.
CREATE OR REPLACE FUNCTION connect_hook_admission() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    cur record;
BEGIN
    SELECT h.status AS hook_status, s.status AS share_status, s.expires_at AS share_expires_at INTO cur
      FROM share_hooks h JOIN shares s ON s.id = h.share_id WHERE h.id = NEW.hook_id;
    IF NOT FOUND OR cur.hook_status <> 'active' THEN
        RAISE EXCEPTION 'connect.hook.admission: the webhook address is removed' USING ERRCODE = 'OVH04';
    END IF;
    IF cur.share_status <> 'active' OR (cur.share_expires_at IS NOT NULL AND cur.share_expires_at <= clock_timestamp()) THEN
        RAISE EXCEPTION 'connect.hook.admission: the share is closed' USING ERRCODE = 'OVH10';
    END IF;
    RETURN NULL;
END
$$;

CREATE CONSTRAINT TRIGGER hook_requests_admission
    AFTER INSERT ON hook_requests DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW WHEN (NEW.delivered_at IS NULL) EXECUTE FUNCTION connect_hook_admission();
