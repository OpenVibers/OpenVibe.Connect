'use strict';
// The viewer's own handle on the consent and denial pages keeps their display capitals, through the real sign-in
// (server/auth/sso.js viewerFrom, which gives req.viewer a camelCase displayName). A display name is free text, so it
// stands after "@" only when it is the same handle with other capitals; anything else shows the handle.
const assert = require('node:assert/strict');
const { boot } = require('./helpers/boot');
const { check, done } = require('./helpers/check');

(async () => {
    const t = await boot();
    try {
        const alex = t.network.addUser('alex');
        const bob = t.network.addUser('bob');
        const { share } = await t.makeShare(alex, { label: 'desk', port: 8080 });
        const redirect = 'http://127.0.0.1:8321/callback';
        const client = await t.get('/oauth/register', { json: { client_name: 'Desk', redirect_uris: [redirect] } });
        assert.equal(client.status, 201, client.text);
        const q = { response_type: 'code', client_id: client.json().client_id, redirect_uri: redirect,
            code_challenge: 'a'.repeat(43), code_challenge_method: 'S256', resource: share.url };
        const authorize = '/oauth/authorize?' + new URLSearchParams(q);
        // Both ways req.viewer is made: a live access token (the SDK's optionalAuth), and an expired one renewed from
        // the refresh token (refreshSession, whose claims come straight from the new token).
        let seq = 0;
        const refreshed = (user) => { const rt = `rt_test_${++seq}`; t.network.state.refresh.set(rt, user); return `ov_refresh=${rt}`; };
        const consentVia = async (o) => {
            const r = await t.get(authorize, o);
            assert.equal(r.status, 200, r.text.slice(0, 300));
            return r.text;
        };
        const consents = async () => [await consentVia({ as: alex }), await consentVia({ cookie: refreshed(alex) })];

        await check('a signed-in viewer whose display name is their handle in other capitals sees it on the consent page', async () => {
            alex.display_name = 'Alex';
            for (const html of await consents()) assert.match(html, /as @Alex\./);
        });

        await check('a display name that is not the same handle never stands after "@"', async () => {
            for (const name of ['bob', 'Alex Smith', '<Alex>', 'Alex_', 'x'.repeat(80)]) {
                alex.display_name = name;
                for (const html of await consents()) {
                    assert.deepEqual(html.match(/asks to use .*? as (@[^.]*)\./)?.[1], '@alex', name);
                    assert.doesNotMatch(html, /<Alex>/, name);
                }
            }
        });

        await check('a session from before display names (no claim) shows the handle', async () => {
            alex.display_name = undefined;
            for (const html of await consents()) assert.match(html, /as @alex\./);
        });

        await check('the denial pages beside it (/grant and both /oauth/authorize answers) spell the viewer the same way', async () => {
            bob.display_name = 'BoB';
            for (const r of [
                await t.get('/grant?share=' + share.id, { as: bob }),
                await t.get(authorize, { as: bob }),
                await t.get('/oauth/authorize', { as: bob, form: { ...q, decision: 'allow' } }),
                await t.get(authorize, { cookie: refreshed(bob) }),
            ]) {
                assert.equal(r.status, 403);
                assert.equal(r.headers.get('location'), null);
                assert.match(r.text, /has not let @BoB in/);
            }
            bob.display_name = 'Bob Jones';
            for (const o of [{ as: bob }, { cookie: refreshed(bob) }]) assert.match((await t.get(authorize, o)).text, /has not let @bob in/);
        });

        await check('the spelling changes only the words: allowing still issues a code', async () => {
            alex.display_name = 'ALEX';
            const ok = await t.get('/oauth/authorize', { as: alex, form: { ...q, decision: 'allow' } });
            assert.equal(ok.status, 303, ok.text.slice(0, 300));
            assert.match(new URL(ok.headers.get('location')).searchParams.get('code') || '', /\S/);
        });
    } finally { await t.close(); }
    done();
})().catch((e) => { process.stderr.write(e.stack + '\n'); process.exit(1); });
