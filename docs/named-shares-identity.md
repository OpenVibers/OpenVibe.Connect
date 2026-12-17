# Named shares and OpenVibe identity

Named shares authorize the immutable Network subject, not a username or the text shown in the editor. A username is resolved by Network only when adding an eligible registered recipient. Unchanged recipients keep their original subject if the name recorded for the share later changes hands.

Rollout: install Network's Connect service grant for `identity.subject.resolve` before deploying the new Connect version. Drain old Connect readers and writers before applying migration 0019. Close or restart old proxy workers instead of keeping cached gates alive. The migration invalidates previous named-share tickets and tokens by changing the share policy version. Old name-only grants are not safe to backfill; the owner and owner tools still work, and the owner must review and re-add named recipients. Other visibility modes, hostname reservations and storage names are unchanged.

Review: use a test account to create a share, rename its recipient, and confirm the same recipient can still open the share. Verify legacy share repairs with test accounts before enabling global self-service renames. Check share, signed OAuth grant, and embedded Party flows. A username reassignment is never authority to reveal a private share.
