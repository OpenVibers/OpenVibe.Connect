'use strict';
/**
 * What a share is for (plan 286, the Link family 12-05: "opaque share labels"): the owner writes it on the form that
 * makes the share and changes or clears it on the share's page; it shows in their list and on that page, and a visitor
 * who was let in reads it on the waiting page. Someone who was not let in never sees it.
 *   node test/share-purpose.test.js
 */
const assert = require('assert');
const { boot } = require('./helpers/boot');
const { check, done } = require('./helpers/check');

(async () => {
    const t = await boot();
    const kim = t.network.addUser('kim');
    const sam = t.network.addUser('sam');
    const lee = t.network.addUser('lee');
    let share;

    await check('the form asks what it is for, and the share keeps it as one tidy line', async () => {
        const home = await t.get('/', { as: kim });
        assert.match(home.text, /<input name="note" maxlength="200"/, 'the make-a-share form has the field');
        const r = await t.get('/shares', { as: kim, form: { label: 'portal', port: '8790', mode: 'named', named: 'sam', note: '  My agent portal,\n  for Sam to try  ' } });
        assert.strictEqual(r.status, 201, r.text.slice(0, 300));
        share = (await t.get('/api/v1/shares', { as: kim })).json().shares[0];
        assert.strictEqual(share.note, 'My agent portal, for Sam to try');
        assert.match(r.text, /<p class="cn-for">My agent portal, for Sam to try<\/p>/, 'its page says what it is for');
    });

    await check('the owner\'s list says what each share is for', async () => {
        const home = await t.get('/', { as: kim });
        assert.match(home.text, /<b>portal--kim\.[^<]+<\/b><span class="cn-share-for">My agent portal, for Sam to try<\/span>/);
    });

    await check('a visitor who was let in reads it on the waiting page; one who was not never sees it', async () => {
        const e = await t.enter(sam, share, '/');
        assert.strictEqual(e.status, 303);
        const page = await t.share(share.host, '/', { cookie: e.cookie, headers: { accept: 'text/html' } });
        assert.strictEqual(page.status, 503);
        assert.match(page.text, /What it is for: “My agent portal, for Sam to try”\./);
        const denied = await t.enter(lee, share, '/');
        assert.notStrictEqual(denied.status, 303, 'lee is not let in');
        assert.ok(!denied.grant.text.includes('My agent portal'), 'the "not for you" page keeps it private');
        const guest = await t.share(share.host, '/', { headers: { accept: 'text/html' } });
        assert.strictEqual(guest.status, 302, 'a stranger goes to sign in first');
        assert.ok(!String(guest.text || '').includes('My agent portal'));
    });

    await check('the share\'s page changes it; left as it was, it stays; emptied, it is gone', async () => {
        const changed = await t.get(`/shares/${share.id}/policy`, { as: kim, form: { mode: 'named', named: 'sam', note: 'Home dashboard' } });
        assert.strictEqual(changed.status, 303);
        const page = await t.get(`/shares/${share.id}`, { as: kim });
        assert.match(page.text, /<p class="cn-for">Home dashboard<\/p>/);
        assert.match(page.text, /<input name="note" maxlength="200" value="Home dashboard"/, 'the form holds it to edit');
        await t.get(`/shares/${share.id}/policy`, { as: kim, form: { mode: 'named', named: 'sam' } });
        assert.strictEqual((await t.get(`/api/v1/shares/${share.id}`, { as: kim })).json().share.note, 'Home dashboard', 'a form without the field keeps it');
        await t.get(`/shares/${share.id}/policy`, { as: kim, form: { mode: 'named', named: 'sam', note: '   ' } });
        assert.strictEqual((await t.get(`/api/v1/shares/${share.id}`, { as: kim })).json().share.note, null, 'only spaces clears it');
        const after = await t.get(`/shares/${share.id}`, { as: kim });
        assert.ok(!after.text.includes('class="cn-for"'));
    });

    await t.close();
    done();
})().catch((err) => { console.error(err); process.exit(1); });
