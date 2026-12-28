-- phase: expand
-- A share's note says what it is for, and the people let in read it on the waiting page (plan 286). Until then only
-- its owner ever saw it: a note already saved was written for the owner alone, so it stays theirs (false) until they
-- save it again where the form says who reads it. Rows the running release adds get false too; the new code sets it.
ALTER TABLE shares ADD COLUMN note_shown boolean NOT NULL DEFAULT false;
