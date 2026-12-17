'use strict';
// Owner labels are presentation, never evidence of who may open a share.
const assert = require('node:assert/strict');
const { boot } = require('./helpers/boot');
const { check, done } = require('./helpers/check');
const views = require('../server/views');
const { createOwnerLabel } = require('../server/identity/owner-label');

(async () => {
    const t = await boot();
    try {
        const owner = t.network.addUser('northstar');
        const visitor = t.network.addUser('reader');
        const { share } = await t.makeShare(owner, { label: 'demo', port: 8080 });
        const redirect = 'http://127.0.0.1:8321/callback';
        const client = await t.get('/oauth/register', { json: { client_name: 'Desk', redirect_uris: [redirect] } });
        assert.equal(client.status, 201);
        const q = { response_type: 'code', client_id: client.json().client_id, redirect_uri: redirect,
            code_challenge: 'a'.repeat(43), code_challenge_method: 'S256', resource: share.url };
        const authorize = '/oauth/authorize?' + new URLSearchParams(q);
        const grant = '/grant?share=' + share.id;
        const lookups = () => t.network.requests.filter((r) => r.path === '/internal/identity/resolve');

        await check('no display lookup before sign-in or on a successful grant', async () => {
            assert.equal((await t.get(authorize)).status, 303);
            assert.equal((await t.get(grant)).status, 303);
            assert.equal((await t.get(grant, { as: owner })).status, 303);
            assert.equal(lookups().length, 0);
        });

        await check('consent and all three denials use current case and a separate handle, not the saved label', async () => {
            owner.display_name = 'NorthStar';
            const consent = await t.get(authorize, { as: owner });
            assert.equal(consent.status, 200);
            assert.match(consent.text, /as @northstar\. Shared by NorthStar \(@northstar\)/);
            assert.equal(consent.headers.get('cache-control'), 'no-store');
            owner.display_name = 'NorthSTAR';
            for (const response of [
                await t.get(grant, { as: visitor }),
                await t.get(authorize, { as: visitor }),
                await t.get('/oauth/authorize', { as: visitor, form: { ...q, decision: 'allow' } }),
            ]) {
                assert.equal(response.status, 403);
                assert.equal(response.headers.get('location'), null);
                assert.equal(response.headers.get('cache-control'), 'no-store');
                assert.match(response.text, /NorthSTAR \(@northstar\) has not let @reader in/);
            }
            assert.equal(lookups().length, 4);
            for (const r of lookups()) assert.equal(r.query, '?subject_id=' + owner.subject);
            assert.ok(t.network.tokenRequests.some((r) => r.scope === 'identity.subject.resolve' && r.audience === 'openvibe.network'));
        });

        await check('a reclaimed handle cannot move the label or reveal the new name to a denied visitor', async () => {
            owner.username = 'newstar';
            owner.display_name = 'NewStar';
            const other = t.network.addUser('northstar');
            other.display_name = 'NORTHSTAR';
            const consent = await t.get(authorize, { as: owner });
            assert.match(consent.text, /as @newstar\. Shared by NewStar \(@newstar\)/);
            assert.doesNotMatch(consent.text, /NORTHSTAR/);
            const denied = await t.get(grant, { as: other });
            assert.equal(denied.status, 403);
            assert.match(denied.text, /The share owner has not let @northstar in/);
            assert.doesNotMatch(denied.text, /newstar/i);
        });

        await check('Network failure never falls back to a stale owner or changes an access decision', async () => {
            t.network.setDown(true);
            try {
                const denied = await t.get(authorize, { as: visitor });
                assert.equal(denied.status, 403);
                assert.match(denied.text, /The share owner has not let @reader in/);
                const consent = await t.get(authorize, { as: owner });
                assert.equal(consent.status, 200);
                assert.match(consent.text, /as @newstar\. The owner's name is unavailable/);
            } finally { t.network.setDown(false); }
        });

        await check('only an active matching user can supply a label; a display name cannot change the handle', async () => {
            const user = { subject: { type: 'user', id: owner.subject }, username: 'newstar', display_name: 'NewStar', banned: false };
            let data;
            const resolve = createOwnerLabel({ config: t.config, fetchImpl: async (url) =>
                Response.json(url.endsWith('/oauth/token') ? { access_token: 'local' } : data) });
            for (const patch of [{ banned: true }, { deleted: true }, { username: null },
                { subject: { type: 'guest', id: owner.subject } }, { subject: { type: 'user', id: visitor.subject } }]) {
                data = { ...user, ...patch };
                assert.equal(await resolve(share, { allowed: true }), null);
            }
            data = { ...user, display_name: 'AnotherPerson' };
            assert.equal(await resolve(share, { allowed: true }), '@newstar');
            assert.equal(await resolve({ ...share, owner_subject: '' }, { allowed: true }), null);
        });

        await check('edge errors and reconnect notifications do not name the former handle or fetch an owner', async () => {
            const before = lookups().length;
            const { cookie } = await t.enter(owner, share);
            const offline = await t.share(share.host, '/', { cookie });
            assert.equal(offline.status, 503);
            assert.doesNotMatch(offline.text, /northstar(?:'|&#39;|&apos;)s computer/i);
            assert.equal((await t.ctx.notifier.shareBack(visitor.subject, share)).sent, true);
            const push = t.network.requests.find((r) => r.path === '/internal/notifications/push');
            const notice = JSON.parse(push.body);
            assert.equal(notice.url, share.url);
            assert.doesNotMatch(notice.message, /northstar|newstar/i);
            assert.equal(lookups().length, before);
        });

        await check('the views still escape owner text and never read the historical owner field', async () => {
            const input = { share: { ...share, owner_username: 'stale' }, ownerLabel: '<b>Sam & Moe</b>', viewer: visitor };
            for (const html of [views.grantDenied(input), views.oauthConsent({ ...input, client: { name: 'Desk' }, fields: q })]) {
                assert.match(html, /&lt;b&gt;Sam &amp; Moe&lt;\/b&gt;/);
                assert.doesNotMatch(html, /stale|<b>Sam/);
            }
        });
    } finally { await t.close(); }
    done();
})().catch((e) => { process.stderr.write(e.stack + '\n'); process.exit(1); });
