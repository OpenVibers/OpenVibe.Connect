'use strict';
const assert = require('node:assert/strict');
const { boot } = require('./helpers/boot');

(async () => {
    const t = await boot();
    try {
        const owner = t.network.addUser('owner');
        const recipient = t.network.addUser('recipient');
        const { share } = await t.makeShare(owner, { label: 'desk', port: 1234, mode: 'named', named: ['recipient'] });
        assert.equal((await t.enter(recipient, share)).status, 303);
        assert.ok(!JSON.stringify(share).includes(recipient.subject), 'binding internals do not leave the API');
        recipient.username = 'renamed';
        t.network.state.byUsername.set('renamed', recipient);
        const newHolder = t.network.addUser('recipient');
        assert.equal((await t.enter(recipient, share)).status, 303, 'previously granted subject still enters');
        assert.equal((await t.enter(newHolder, share)).status, 403, 'new account with the old name is not granted');
        const patch = (body) => t.get(`/api/v1/shares/${share.id}`, { as: owner, method: 'PATCH', json: body });
        assert.equal((await patch({ named: ['recipient'], note: 'edit only' })).status, 200);
        assert.equal((await t.enter(newHolder, share)).status, 403, 'keeping an existing binding does not re-resolve the name');
        await t.ctx.s.db.exec('UPDATE shares SET named_subjects = NULL, policy_version = policy_version + 1 WHERE id = $1', [share.id]);
        t.ctx.proxy.forget(share.host);
        assert.equal((await t.enter(recipient, share)).status, 403, 'unproven legacy recipient requires review');
        assert.equal((await t.enter(owner, share)).status, 303, 'the owner keeps access');
        assert.equal((await patch({ named: ['renamed'] })).status, 409);
        const rebound = await patch({ named: ['renamed'], confirm_named: true });
        assert.equal(rebound.status, 200, rebound.text);
        assert.equal(rebound.json().share.named_requires_review, false);
        assert.equal((await t.enter(recipient, share)).status, 303);
        const unknown = await patch({ named: ['no_such_account'] });
        assert.equal(unknown.status, 422);
        assert.equal((await t.enter(recipient, share)).status, 303, 'invalid change left committed policy intact');
    } finally { await t.close(); }
    console.log('named recipients follow immutable subjects');
})().catch((err) => { console.error(err); process.exit(1); });
