-- phase: expand
-- Every decision on a report, kept (plan 111): who on staff closed the share, dismissed the report or reopened it,
-- and when. share_reports.handled_by/handled_at hold only the decision in force (a reopen empties them), so without
-- this an appeal wiped out who decided first. A row is written in the same statement that changes the report, so a
-- decision with no row (or a row with no decision) cannot happen. decided_name is the staff member's username at the
-- time, for the page; erasing their account takes both off and keeps the row (server/identity/account-data.js).
CREATE TABLE IF NOT EXISTS share_report_decisions (
    id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    report_id    text NOT NULL REFERENCES share_reports(id) ON DELETE CASCADE,
    action       text NOT NULL CHECK (action IN ('closed_share', 'dismissed', 'reopened')),
    decided_by   text,
    decided_name text,
    decided_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS share_report_decisions_report ON share_report_decisions (report_id, decided_at);
CREATE INDEX IF NOT EXISTS share_report_decisions_by ON share_report_decisions (decided_by) WHERE decided_by IS NOT NULL;
-- Reports decided before this release: their decision in force becomes the first row of their history.
INSERT INTO share_report_decisions (report_id, action, decided_by, decided_at)
SELECT r.id, r.status, r.handled_by, r.handled_at FROM share_reports r
 WHERE r.status IN ('closed_share', 'dismissed') AND r.handled_at IS NOT NULL
   AND NOT EXISTS (SELECT 1 FROM share_report_decisions d WHERE d.report_id = r.id);
