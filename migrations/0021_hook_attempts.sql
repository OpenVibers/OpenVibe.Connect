-- phase: expand
-- A webhook handed to the computer's app is an admitted attempt until the app's answer is recorded (W3-RIGHTS-04).
-- attempt_until is how long that answer may still come (the handoff's own timeout and a margin). A share that closes
-- or an address that is removed meanwhile drops the body and provider headers at once but keeps the payload-free row
-- (method, event id, arrival) until then, so the answer still leaves a true receipt in the delivery log. A row whose
-- attempt never answers (a restart) is dropped by the sweep once attempt_until passes.
ALTER TABLE hook_requests ADD COLUMN IF NOT EXISTS attempt_until timestamptz;
