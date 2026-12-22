'use strict';
/**
 * Hooks that wait for your computer (CON-15): a webhook address on a share, a provider's webhook kept with only the
 * provider's headers and its pointer in the outbox (one transaction), Events' signed delivery handed to the computer
 * once it is connected (503 while it is not, so Events retries), once only, and the sweep after 72 hours.
 *   node test/hooks.test.js
 */
const assert = require('assert');
const contracts = require('openvibe-contracts');
const { signDeliveryHeaders } = require('openvibe-sdk/events');
const { keepHeaders } = require('../server/hooks');
const { boot, startLocalApp } = require('./helpers/boot');
const { check, done } = require('./helpers/check');

const SECRET = 'hook-delivery-secret-0123456789abcdef';

(async () => {
    // Connect's clock is the real one moved by skew (0 but in the checks that move it, which put it back).
    let skew = 0;
    const t = await boot({ env: { CONNECT_EVENTS_SECRET: SECRET }, now: () => Date.now() + skew });
    const app = await startLocalApp();
    const alex = t.network.addUser('alex');
    const bob = t.network.addUser('bob');
    const made = await t.makeShare(alex, { label: 'bot', port: app.port });
    let hook;
    let envelope;

    const settled = async (ref) => {
        for (let i = 0; i < 200; i++) {
            const row = await t.ctx.s.db.maybe('SELECT delivered_at FROM hook_requests WHERE id = $1', [ref]);
            if (!row || row.delivered_at) return true;
            await new Promise((r) => setTimeout(r, 10));
        }
        return false;
    };

    const deliver = async (env, secret = SECRET) => {
        const raw = Buffer.from(JSON.stringify({ event: env }));
        const headers = { 'content-type': 'application/json', ...signDeliveryHeaders(raw, secret), 'x-openvibe-subscription-id': 'sub_x', 'x-openvibe-delivery-attempt': '1' };
        return t.get('/internal/hook-deliveries', { method: 'POST', body: raw, headers });
    };

    await check('the owner makes a webhook address: a path on the app, at most ten, never on another person\'s share', async () => {
        const r = await t.get(`/api/v1/shares/${made.share.id}/hooks`, { as: alex, json: { path: '/webhooks/github', label: 'GitHub pushes' } });
        assert.strictEqual(r.status, 201, r.text);
        hook = r.json().hook;
        assert.match(hook.url, /^https:\/\/connect\.openvibe\.website\/h\/hk_[0-9A-HJKMNP-TV-Z]{26}$/);
        assert.strictEqual(hook.local_path, '/webhooks/github');
        assert.strictEqual((await t.get(`/api/v1/shares/${made.share.id}/hooks`, { as: alex, json: { path: 'no-slash' } })).status, 422);
        assert.strictEqual((await t.get(`/api/v1/shares/${made.share.id}/hooks`, { as: alex, json: { path: '/a b' } })).status, 422);
        assert.strictEqual((await t.get(`/api/v1/shares/${made.share.id}/hooks`, { as: bob, json: { path: '/x' } })).status, 404);
        const list = await t.get(`/api/v1/shares/${made.share.id}/hooks`, { as: alex });
        assert.deepStrictEqual(list.json().hooks.map((h) => h.id), [hook.id]);
        const page = await t.get(`/shares/${made.share.id}`, { as: alex });
        assert.match(page.text, /Webhooks that wait for your computer/);
        assert.ok(page.text.includes(hook.url));
    });

    await check('a provider\'s webhook: 202, sealed, kept with its headers minus hop-by-hop and credentials, its pointer in the outbox', async () => {
        const body = JSON.stringify({ ref: 'refs/heads/main', commits: 3 });
        const r = await t.get(`/h/${hook.id}`, { method: 'POST', body, headers: {
            'content-type': 'application/json', 'x-github-event': 'push', 'x-hub-signature-256': 'sha256=abc',
            cookie: 'session=secret', 'x-forwarded-for': '203.0.113.9', authorization: 'Bearer nope', 'x-openvibe-user': 'mallory',
        } });
        assert.strictEqual(r.status, 202, r.text);
        const ref = r.json().id;
        assert.match(ref, /^hb_/);
        const row = await t.ctx.s.db.one('SELECT method, headers, body, received_at, expires_at FROM hook_requests WHERE id = $1', [ref]);
        assert.strictEqual(row.method, 'POST');
        const kept = t.ctx.hooks.request(ref);
        assert.strictEqual((await kept).body.toString(), body, 'the body is there for the computer, not for the database');
        assert.ok(!Buffer.from(row.body).toString().includes('refs/heads/main'), 'the body is sealed at rest');
        assert.match(Buffer.from(row.body).subarray(0, 4).toString(), /^OVC1$/);
        const names = row.headers.map(([k]) => k);
        assert.ok(names.includes('x-github-event') && names.includes('x-hub-signature-256') && names.includes('content-type'), names.join(','));
        for (const gone of ['cookie', 'x-forwarded-for', 'authorization', 'x-openvibe-user']) {
            assert.ok(!names.includes(gone), `${gone} must not be kept: ${names.join(',')}`);
        }
        const hop = keepHeaders({ connection: 'keep-alive', te: 'trailers', 'proxy-authorization': 'Basic nope', upgrade: 'h2c', 'transfer-encoding': 'chunked', 'x-github-event': 'push' }).map(([k]) => k);
        assert.deepStrictEqual(hop, ['x-github-event'], 'hop-by-hop headers are dropped');
        const lifetime = await t.ctx.s.db.one('SELECT extract(epoch FROM expires_at - received_at)::int AS s FROM hook_requests WHERE id = $1', [ref]);
        assert.strictEqual(lifetime.s, 72 * 3600, 'kept for 72 hours');
        const out = await t.ctx.s.db.many("SELECT envelope FROM service_outbox WHERE envelope->>'event_type' = 'connect.hook.received'");
        assert.strictEqual(out.length, 1);
        envelope = out[0].envelope;
        assert.deepStrictEqual(Object.keys(envelope.payload).sort(), ['body_ref', 'content_type', 'hook_id', 'method', 'received_at', 'share_id', 'size']);
        assert.strictEqual(envelope.payload.body_ref, ref);
        assert.ok(!JSON.stringify(envelope).includes('refs/heads/main'), 'no body in the event');
        const v = contracts.validate('events.event-envelope@1', envelope);
        assert.ok(v.valid !== false, JSON.stringify(v.errors || v));
    });

    await check('the address takes POST, PUT and PATCH only; an unknown address is 404; more than 1 MB is refused', async () => {
        assert.strictEqual((await t.get(`/h/${hook.id}`)).status, 405);
        assert.strictEqual((await t.get('/h/hk_01K9ZZZZZZZZZZZZZZZZZZZZZZ', { method: 'POST', body: '{}' })).status, 404);
        const big = await t.get(`/h/${hook.id}`, { method: 'POST', body: Buffer.alloc(1024 * 1024 + 10, 97), headers: { 'content-type': 'application/octet-stream' } });
        assert.strictEqual(big.status, 413);
    });

    await check('Events\' delivery is 503 while the computer is offline; connecting hands it to the app at the hook\'s path, once', async () => {
        const off = await deliver(envelope);
        assert.strictEqual(off.status, 503, off.text);
        const before = app.seen.length;
        const c = t.client({ key: made.key, port: app.port });
        await c.ready();
        for (let i = 0; i < 100 && !app.seen.slice(before).some((x) => x.url === '/webhooks/github'); i++) await new Promise((r) => setTimeout(r, 20));
        const got = app.seen.slice(before).find((x) => x.url === '/webhooks/github');
        assert.ok(got, 'the app got it');
        assert.strictEqual(got.method, 'POST');
        assert.strictEqual(got.body, JSON.stringify({ ref: 'refs/heads/main', commits: 3 }));
        assert.strictEqual(got.headers['x-github-event'], 'push');
        assert.strictEqual(got.headers['x-hub-signature-256'], 'sha256=abc');
        assert.strictEqual(got.headers['x-openvibe-hook'], hook.id);
        assert.strictEqual(got.headers['x-openvibe-event-id'], envelope.event_id, 'the event\'s own id, whichever way it came');
        assert.strictEqual(got.headers['x-openvibe-received-at'], envelope.payload.received_at, 'the original arrival time');
        assert.strictEqual(got.headers.cookie, undefined);
        assert.ok(await settled(envelope.payload.body_ref), 'the delivery settles');
        const again = await deliver(envelope);
        assert.strictEqual(again.status, 200);
        assert.deepStrictEqual(again.json(), { gone: true }, 'delivered once');
        assert.strictEqual(app.seen.filter((x) => x.url === '/webhooks/github').length, 1);
        const kept = await t.ctx.s.db.one('SELECT length(body)::int AS n, status FROM hook_requests WHERE id = $1', [envelope.payload.body_ref]);
        assert.deepStrictEqual([kept.n, kept.status], [0, 200], 'its body is dropped once delivered');
        const h = (await t.get(`/api/v1/shares/${made.share.id}/hooks`, { as: alex })).json().hooks[0];
        assert.deepStrictEqual([h.received, h.delivered, h.last_status], [1, 1, 200]);
        assert.strictEqual(h.deliveries[0].status, 200, 'the owner sees the delivery');
        assert.strictEqual(h.deliveries[0].method, 'POST');
        assert.strictEqual(h.deliveries[0].path, '/webhooks/github');
        const log = await t.get(`/api/v1/shares/${made.share.id}/hooks/${hook.id}/deliveries`, { as: alex });
        assert.strictEqual(log.status, 200, log.text);
        assert.strictEqual(log.json().deliveries[0].status, 200);
        assert.strictEqual(log.json().deliveries[0].event_id, envelope.event_id);
        const page = await t.get(`/shares/${made.share.id}`, { as: alex });
        assert.match(page.text, /Delivery log/);
        c.stop();
    });

    await check('a delivery must be signed, from this machine; another event type is acknowledged and ignored', async () => {
        assert.strictEqual((await deliver(envelope, 'not-the-secret-0123456789abcdefgh')).status, 401);
        const other = await deliver({ ...envelope, event_type: 'connect.something.else' });
        assert.deepStrictEqual(other.json(), { ignored: true });
    });

    await check('removing the address: it answers 404 and its waiting webhooks are dropped', async () => {
        const w = await t.get(`/h/${hook.id}`, { method: 'POST', body: '{"n":2}', headers: { 'content-type': 'application/json' } });
        assert.strictEqual(w.status, 202);
        const r = await t.get(`/api/v1/shares/${made.share.id}/hooks/${hook.id}`, { as: alex, method: 'DELETE' });
        assert.strictEqual(r.status, 200, r.text);
        assert.strictEqual((await t.get(`/h/${hook.id}`, { method: 'POST', body: '{}' })).status, 404);
        const left = await t.ctx.s.db.one('SELECT count(*)::int AS n FROM hook_requests WHERE hook_id = $1 AND delivered_at IS NULL', [hook.id]);
        assert.strictEqual(left.n, 0);
    });

    await check('the sweep removes webhooks past their 72 hours', async () => {
        const h2 = (await t.get(`/api/v1/shares/${made.share.id}/hooks`, { as: alex, json: { path: '/x' } })).json().hook;
        const ref = (await t.get(`/h/${h2.id}`, { method: 'POST', body: 'old' })).json().id;
        await t.ctx.s.db.exec("UPDATE hook_requests SET expires_at = now() - interval '1 minute' WHERE id = $1", [ref]);
        await t.ctx.expireSweep();
        assert.strictEqual((await t.ctx.s.db.maybe('SELECT id FROM hook_requests WHERE id = $1', [ref])), null);
    });

    await check('a body written before sealing is sealed by the sweep and still reaches the app', async () => {
        const h2 = (await t.get(`/api/v1/shares/${made.share.id}/hooks`, { as: alex, json: { path: '/x/legacy' } })).json().hook;
        const ref = 'hb_legacy0123456789ab';
        await t.ctx.s.db.exec(`INSERT INTO hook_requests (id, hook_id, method, headers, body, received_at, expires_at)
                               VALUES ($1, $2, 'POST', '[]'::jsonb, $3::bytea, now(), now() + interval '72 hours')`, [ref, h2.id, Buffer.from('plain at rest')]);
        await t.ctx.hooks.sweep();
        const row = await t.ctx.s.db.one('SELECT body FROM hook_requests WHERE id = $1', [ref]);
        assert.ok(!Buffer.from(row.body).toString().includes('plain at rest'), 'the sweep sealed it');
        assert.strictEqual((await t.ctx.hooks.request(ref)).body.toString(), 'plain at rest');
        await t.get(`/api/v1/shares/${made.share.id}/hooks/${h2.id}`, { as: alex, method: 'DELETE' });
    });

    await check('retirement is one way: maintenance never puts a body back on a delivered, expired or closed webhook', async () => {
        const db = t.ctx.s.db;
        const h = (await t.get(`/api/v1/shares/${made.share.id}/hooks`, { as: alex, json: { path: '/x/retire' } })).json().hook;
        const legacy = (id, body, extra = '') => db.exec(`INSERT INTO hook_requests (id, hook_id, method, headers, body, received_at, expires_at, event_id${extra ? ', delivered_at, status' : ''})
            VALUES ($1, $2, 'POST', '[["x-github-event","push"]]'::jsonb, $3::bytea, now(), now() + interval '72 hours', $4${extra})`, [id, h.id, Buffer.from(body), `evt_${id}`]);
        await legacy('hb_retire_waiting0001', 'still waiting');
        await legacy('hb_retire_delivered01', 'old delivered body', ', now(), 200');
        await legacy('hb_retire_expired0001', 'expired body');
        await db.exec("UPDATE hook_requests SET expires_at = now() - interval '1 second' WHERE id = 'hb_retire_expired0001'");
        // A settle between the legacy pass reading a body and writing it back: the write must not land.
        const real = db.exec.bind(db);
        db.exec = async (q, v) => {
            if (/SET body = \$3/.test(q) && v[1] === 'hb_retire_waiting0001') { db.exec = real; await t.ctx.hooks.settle('hb_retire_waiting0001', 204); }
            return real(q, v);
        };
        assert.strictEqual(await t.ctx.hooks.sealLegacy(), 0, 'nothing sealed: the only waiting body settled first');
        db.exec = real;
        const rows = await db.many("SELECT id, length(body)::int AS n, headers, delivered_at FROM hook_requests WHERE hook_id = $1 ORDER BY id", [h.id]);
        const by = Object.fromEntries(rows.map((r) => [r.id, r]));
        assert.strictEqual(by.hb_retire_waiting0001.n, 0, 'the settled body stays gone');
        assert.deepStrictEqual(by.hb_retire_waiting0001.headers, [], 'and its provider headers');
        assert.strictEqual(by.hb_retire_expired0001.n, Buffer.byteLength('expired body'), 'an expired body is not rewritten, only removed');
        await t.ctx.hooks.sweep();
        assert.strictEqual(await db.maybe("SELECT id FROM hook_requests WHERE id = 'hb_retire_expired0001'"), null, 'expired: removed');
        const old = await db.one("SELECT length(body)::int AS n, headers FROM hook_requests WHERE id = 'hb_retire_delivered01'");
        assert.deepStrictEqual([old.n, old.headers], [0, []], 'a delivered legacy row keeps no body or headers');
        const log = await db.many('SELECT request_id, status, event_id FROM hook_deliveries WHERE hook_id = $1', [h.id]);
        assert.deepStrictEqual(log.map((d) => [d.request_id, d.status, d.event_id]), [['hb_retire_waiting0001', 204, 'evt_hb_retire_waiting0001']], 'the receipt stays, true');
        assert.strictEqual(await t.ctx.hooks.fail('hb_retire_waiting0001', 502, 'late'), false, 'a delivered webhook is never logged as failed');
        // A waiting webhook and an expiry together: a legacy sealing that fails does not hold the expiry back.
        await legacy('hb_retire_waiting0002', 'waits on');
        const ref = (await t.get(`/h/${h.id}`, { method: 'POST', body: 'soon expired' })).json().id;
        await db.exec("UPDATE hook_requests SET expires_at = now() - interval '1 second' WHERE id = $1", [ref]);
        db.exec = async (q, v) => { if (/SET body = \$3/.test(q)) throw new Error('synthetic'); return real(q, v); };
        try { assert.strictEqual(await t.ctx.hooks.sweep(), 1, 'the expired one goes'); } finally { db.exec = real; }
        assert.strictEqual((await t.ctx.hooks.request('hb_retire_waiting0002')).body.toString(), 'waits on', 'the waiting one is kept for a retry');
        await t.get(`/api/v1/shares/${made.share.id}/hooks/${h.id}`, { as: alex, method: 'DELETE' });
    });

    await check('a share holds at most 1,000 waiting webhooks', async () => {
        const h2 = (await t.get(`/api/v1/shares/${made.share.id}/hooks`, { as: alex, json: { path: '/x/full' } })).json().hook;
        await t.ctx.s.db.exec(`INSERT INTO hook_requests (id, hook_id, method, headers, body, received_at, expires_at, event_id)
                               SELECT 'hb_q' || g, $1, 'POST', '[]'::jsonb, ''::bytea, now(), now() + interval '72 hours', 'evt_q' || g
                               FROM generate_series(1, 1000) g`, [h2.id]);
        const r = await t.get(`/h/${h2.id}`, { method: 'POST', body: '{}' });
        assert.strictEqual(r.status, 429, r.text);
        assert.strictEqual(r.json().error, 'hook.queue_full');
        await t.get(`/api/v1/shares/${made.share.id}/hooks/${h2.id}`, { as: alex, method: 'DELETE' });
    });

    await check('a webhook that waited goes to the app as soon as its computer connects; Events\' retry then finds it settled', async () => {
        const h3 = (await t.get(`/api/v1/shares/${made.share.id}/hooks`, { as: alex, json: { path: '/webhooks/waited' } })).json().hook;
        const w = await t.get(`/h/${h3.id}`, { method: 'POST', body: '{"waited":true}', headers: { 'content-type': 'application/json' } });
        assert.strictEqual(w.status, 202);
        const env = (await t.ctx.s.db.one("SELECT envelope FROM service_outbox WHERE envelope->'payload'->>'body_ref' = $1", [w.json().id])).envelope;
        const before = app.seen.length;
        const c = t.client({ key: made.key, port: app.port });
        await c.ready();
        for (let i = 0; i < 100 && !app.seen.slice(before).some((x) => x.url === '/webhooks/waited'); i++) await new Promise((r) => setTimeout(r, 20));
        const got = app.seen.slice(before).find((x) => x.url === '/webhooks/waited');
        assert.ok(got, 'handed over on connect');
        assert.strictEqual(got.body, '{"waited":true}');
        assert.strictEqual(got.headers['x-openvibe-event-id'], env.event_id, 'the event\'s own id');
        assert.ok(await settled(w.json().id), 'the handover settles');
        const late = await deliver(env);
        assert.deepStrictEqual(late.json(), { gone: true }, 'Events\' delivery finds it settled');
        assert.strictEqual(app.seen.filter((x) => x.url === '/webhooks/waited').length, 1, 'once');
        c.stop();
    });

    await check('with the computer connected, Events\' delivery hands the webhook over itself', async () => {
        const h4 = (await t.get(`/api/v1/shares/${made.share.id}/hooks`, { as: alex, json: { path: '/webhooks/live' } })).json().hook;
        const c = t.client({ key: made.key, port: app.port });
        await c.ready();
        const w = await t.get(`/h/${h4.id}`, { method: 'POST', body: '{"live":1}', headers: { 'content-type': 'application/json' } });
        const env = (await t.ctx.s.db.one("SELECT envelope FROM service_outbox WHERE envelope->'payload'->>'body_ref' = $1", [w.json().id])).envelope;
        const r = await deliver(env);
        assert.deepStrictEqual(r.json(), { delivered: true, status: 200 });
        const got = app.seen.filter((x) => x.url === '/webhooks/live');
        assert.strictEqual(got.length, 1);
        assert.strictEqual(got[0].headers['x-openvibe-event-id'], env.event_id);
        c.stop();
    });

    await check('every waiting webhook replays in order when its computer connects, past one batch', async () => {
        const h = (await t.get(`/api/v1/shares/${made.share.id}/hooks`, { as: alex, json: { path: '/webhooks/order' } })).json().hook;
        for (let i = 0; i < 105; i++) {
            const r = await t.get(`/h/${h.id}`, { method: 'POST', body: JSON.stringify({ i }), headers: { 'content-type': 'application/json' } });
            assert.strictEqual(r.status, 202, r.text);
        }
        const before = app.seen.length;
        const c = t.client({ key: made.key, port: app.port });
        await c.ready();
        const got = () => app.seen.slice(before).filter((x) => x.url === '/webhooks/order');
        for (let i = 0; i < 500 && got().length < 105; i++) await new Promise((r) => setTimeout(r, 20));
        assert.strictEqual(got().length, 105, 'every waiting webhook is handed over');
        assert.deepStrictEqual(got().map((x) => JSON.parse(x.body).i), Array.from({ length: 105 }, (_, i) => i), 'oldest first');
        c.stop();
    });

    await check('closing the share: no waiting body is handed over again, and the sweep drops it; the delivery log stays', async () => {
        const other = await t.makeShare(alex, { label: 'closing', port: app.port });
        const h = (await t.get(`/api/v1/shares/${other.share.id}/hooks`, { as: alex, json: { path: '/webhooks/closing' } })).json().hook;
        const ref = (await t.get(`/h/${h.id}`, { method: 'POST', body: '{"close":1}' })).json().id;
        await t.ctx.hooks.fail(ref, 503, 'synthetic offline');
        const env = (await t.ctx.s.db.one("SELECT envelope FROM service_outbox WHERE envelope->'payload'->>'body_ref' = $1", [ref])).envelope;
        await t.ctx.shares.revoke({ subject: other.share.owner_subject }, other.share.id);
        assert.strictEqual(await t.ctx.hooks.request(ref), null, 'closed: its body is no one\'s to receive');
        assert.deepStrictEqual((await deliver(env)).json(), { gone: true });
        assert.strictEqual(await t.ctx.s.db.maybe('SELECT id FROM hook_requests WHERE id = $1', [ref]), null, 'dropped as the share closed');
        assert.deepStrictEqual(await t.ctx.hooks.retire(), { emptied: 0, dropped: 0 }, 'the sweep finds nothing left');
        assert.strictEqual(Number(await t.ctx.s.db.value('SELECT count(*)::int FROM hook_deliveries WHERE request_id = $1', [ref])), 1, 'the owner still sees the attempt');
    });

    await check('a share that closes drops its waiting bodies right then, not at the next sweep: by its owner, after a report, on its deadline', async () => {
        const db = t.ctx.s.db;
        const waiting = async (label) => {
            const sh = await t.makeShare(alex, { label, port: app.port });
            const h = (await t.get(`/api/v1/shares/${sh.share.id}/hooks`, { as: alex, json: { path: `/webhooks/${label}` } })).json().hook;
            const ref = (await t.get(`/h/${h.id}`, { method: 'POST', body: JSON.stringify({ label }) })).json().id;
            assert.strictEqual(await t.ctx.hooks.fail(ref, 503, 'synthetic offline'), true);
            return { share: sh.share, ref };
        };
        const kept = async (ref) => Boolean(await db.maybe('SELECT id FROM hook_requests WHERE id = $1', [ref]));
        const receipts = async (ref) => Number(await db.value('SELECT count(*)::int FROM hook_deliveries WHERE request_id = $1', [ref]));
        // Another share past its deadline, not yet marked closed: only the share that closes is retired.
        const late = await waiting('close-late');
        await db.exec("UPDATE shares SET expires_at = now() - interval '1 second' WHERE id = $1", [late.share.id]);

        const mine = await waiting('close-owner');
        assert.strictEqual((await t.get(`/api/v1/shares/${mine.share.id}`, { as: alex, method: 'DELETE' })).status, 200);
        assert.strictEqual(await kept(mine.ref), false, 'closed by its owner: the waiting body is gone');
        assert.strictEqual(await receipts(mine.ref), 1, 'its receipt stays');

        const reported = await waiting('close-report');
        const staff = t.network.addUser('staff_hooks', { role: 'admin' });
        const { id } = await t.ctx.shares.report({ host: reported.share.host, reason: 'abuse' });
        assert.strictEqual((await t.ctx.shares.handleReport({ subject: staff.subject, role: 'admin' }, id, 'close')).share.status, 'revoked');
        assert.strictEqual(await kept(reported.ref), false, 'closed after a report: gone');
        assert.strictEqual(await receipts(reported.ref), 1);
        assert.strictEqual(await kept(late.ref), true, 'another share is left to its own close');

        const due = await t.ctx.shares.expireDue();
        assert.ok(due.some((r) => r.id === late.share.id));
        assert.strictEqual(await kept(late.ref), false, 'closed on its deadline: gone, before the webhook sweep runs');
        assert.strictEqual(await receipts(late.ref), 1);

        // Retirement failing never keeps a share open, nor its body: the closing statement itself dropped it.
        const stuck = await waiting('close-fails');
        const realRetire = t.ctx.hooks.retire;
        t.ctx.hooks.retire = async () => { throw new Error('synthetic'); };
        try { assert.strictEqual((await t.ctx.shares.revoke({ subject: alex.subject }, stuck.share.id)).status, 'revoked'); } finally { t.ctx.hooks.retire = realRetire; }
        assert.strictEqual(await t.ctx.hooks.request(stuck.ref), null);
        assert.strictEqual(await kept(stuck.ref), false, 'gone with the close, though the cleanup after it failed');
        assert.strictEqual(await receipts(stuck.ref), 1);
    });

    await check('close-and-admitted-outcomes: a handoff in flight as its share closes or its address goes keeps a payload-free row, so its answer still leaves a true receipt', async () => {
        const db = t.ctx.s.db;
        const row = (ref) => db.maybe('SELECT length(body)::int AS n, headers, delivered_at, status FROM hook_requests WHERE id = $1', [ref]);
        const receipts = (ref) => db.many('SELECT status, error FROM hook_deliveries WHERE request_id = $1 ORDER BY id', [ref]);
        const sh = await t.makeShare(alex, { label: 'admitted', port: app.port });
        const h = (await t.get(`/api/v1/shares/${sh.share.id}/hooks`, { as: alex, json: { path: '/webhooks/admitted' } })).json().hook;
        const post = async (hk, n) => (await t.get(`/h/${hk.id}`, { method: 'POST', body: JSON.stringify({ n }), headers: { 'content-type': 'application/json', 'x-github-event': 'push' } })).json().id;
        const answered = await post(h, 1);
        const refused = await post(h, 2);
        const lost = await post(h, 3);
        const waiting = await post(h, 4);
        // Three handoffs are admitted (request(), as both delivery paths do) and still awaiting the app when the owner closes.
        for (const ref of [answered, refused, lost]) assert.ok(await t.ctx.hooks.request(ref), 'admitted');
        assert.strictEqual((await t.get(`/api/v1/shares/${sh.share.id}`, { as: alex, method: 'DELETE' })).status, 200);
        for (const ref of [answered, refused, lost]) {
            const r = await row(ref);
            assert.ok(r, 'its payload-free row stays for the answer');
            assert.deepStrictEqual([r.n, r.headers, r.delivered_at], [0, [], null], 'its body and provider headers are gone at the close');
            assert.strictEqual(await t.ctx.hooks.request(ref), null, 'and it is no one\'s to receive');
        }
        assert.strictEqual(await row(waiting), null, 'a sibling never handed over is dropped at the close, not held by the others');
        // The app's answers come after the close: each is logged as it was.
        assert.strictEqual(await t.ctx.hooks.settle(answered, 202), true, 'the answer is recorded');
        assert.deepStrictEqual((await receipts(answered)).map((d) => d.status), [202], 'a true receipt: delivered');
        assert.strictEqual(await t.ctx.hooks.fail(refused, 502, 'the app answered 502'), true, 'the refusal is recorded');
        assert.deepStrictEqual((await receipts(refused)).map((d) => [d.status, d.error]), [[502, 'the app answered 502']], 'a true receipt: refused');
        const counted = await db.one('SELECT delivered::int AS n, last_status FROM share_hooks WHERE id = $1', [h.id]);
        assert.deepStrictEqual([counted.n, counted.last_status], [1, 502], 'the address counts the delivery and shows the latest answer');
        // Once the attempts are over (no answer ever comes for one, as after a restart), the sweep drops what was not delivered.
        assert.deepStrictEqual(await t.ctx.hooks.retire({ shareId: sh.share.id }), { emptied: 0, dropped: 0 }, 'kept while an answer may still come');
        await db.exec("UPDATE hook_requests SET attempt_until = now() - interval '1 second' WHERE id = ANY($1)", [[refused, lost]]);
        await t.ctx.hooks.sweep();
        assert.strictEqual(await row(refused), null, 'refused and over: gone');
        assert.strictEqual(await row(lost), null, 'never answered and over: gone');
        const kept = await row(answered);
        assert.deepStrictEqual([kept.n, kept.status], [0, 202], 'the delivered one is kept payload-free, like any delivered webhook');
        assert.strictEqual((await receipts(refused)).length, 1, 'the receipts stay');

        // The same for an address removed while its handoff is in flight (the share stays open).
        const h2 = (await t.get(`/api/v1/shares/${made.share.id}/hooks`, { as: alex, json: { path: '/webhooks/admitted-removed' } })).json().hook;
        const inFlight = await post(h2, 5);
        const queued = await post(h2, 6);
        assert.ok(await t.ctx.hooks.request(inFlight));
        assert.strictEqual((await t.get(`/api/v1/shares/${made.share.id}/hooks/${h2.id}`, { as: alex, method: 'DELETE' })).status, 200);
        const r2 = await row(inFlight);
        assert.ok(r2, 'removed address: the in-flight row stays');
        assert.deepStrictEqual([r2.n, r2.headers], [0, []], 'without its body or provider headers');
        assert.strictEqual(await row(queued), null, 'removed address: the queued one is dropped');
        assert.strictEqual(await t.ctx.hooks.settle(inFlight, 200), true);
        assert.deepStrictEqual((await receipts(inFlight)).map((d) => d.status), [200], 'a true receipt after the removal');
    });

    await check('closing a closed share again finishes a let-go that failed the first time', async () => {
        const db = t.ctx.s.db;
        const sh = await t.makeShare(alex, { label: 'close-twice', port: app.port });
        const h = (await t.get(`/api/v1/shares/${sh.share.id}/hooks`, { as: alex, json: { path: '/webhooks/twice' } })).json().hook;
        const ref = (await t.get(`/h/${h.id}`, { method: 'POST', body: '{"twice":1}' })).json().id;
        // An attempt that was admitted and is over (its answer never came): only retire() drops its payload-free row.
        assert.ok(await t.ctx.hooks.request(ref));
        await db.exec("UPDATE hook_requests SET attempt_until = now() - interval '1 second' WHERE id = $1", [ref]);
        const row = () => db.maybe('SELECT length(body)::int AS n, headers FROM hook_requests WHERE id = $1', [ref]);
        const realRetire = t.ctx.hooks.retire;
        t.ctx.hooks.retire = async () => { throw new Error('synthetic'); };
        try { assert.strictEqual((await t.get(`/api/v1/shares/${sh.share.id}`, { as: alex, method: 'DELETE' })).status, 200); } finally { t.ctx.hooks.retire = realRetire; }
        const left = await row();
        assert.ok(left, 'the first let-go failed: the row is left');
        assert.deepStrictEqual([left.n, left.headers], [0, []], 'but its body and provider headers went with the close');
        assert.strictEqual((await t.get(`/api/v1/shares/${sh.share.id}`, { as: alex, method: 'DELETE' })).status, 200);
        assert.strictEqual(await row(), null, 'the owner\'s retry drops it, without waiting for the sweep');
    });

    await check('shares ending on their deadline let their computers go before any webhook cleanup, and one share\'s failing cleanup leaves the others\'', async () => {
        const db = t.ctx.s.db;
        const ending = async (label) => {
            const sh = await t.makeShare(alex, { label, port: app.port });
            const h = (await t.get(`/api/v1/shares/${sh.share.id}/hooks`, { as: alex, json: { path: `/webhooks/${label}` } })).json().hook;
            const c = t.client({ key: sh.key, port: app.port });
            await c.ready();
            // Posted once connected: it waits (nothing hands it over here) as the deadline passes.
            const ref = (await t.get(`/h/${h.id}`, { method: 'POST', body: JSON.stringify({ label }) })).json().id;
            return { share: sh.share, ref, c };
        };
        const a = await ending('ends-a');
        const b = await ending('ends-b');
        await db.exec("UPDATE shares SET expires_at = now() - interval '1 second' WHERE id = ANY($1)", [[a.share.id, b.share.id]]);
        const waitingRow = (ref) => db.maybe('SELECT id FROM hook_requests WHERE id = $1 AND delivered_at IS NULL', [ref]);
        assert.ok(await waitingRow(a.ref) && await waitingRow(b.ref), 'both wait');
        const connectedAtCleanup = {};
        let bAtSweep = 'not run';
        const realRetire = t.ctx.hooks.retire;
        t.ctx.hooks.retire = async (o = {}) => {
            if (o.shareId) connectedAtCleanup[o.shareId] = Boolean(t.ctx.tunnels.get(o.shareId) || t.ctx.tunnels.get(a.share.id) || t.ctx.tunnels.get(b.share.id));
            if (o.shareId === a.share.id) throw new Error('synthetic');
            return realRetire(o);
        };
        const realSweep = t.ctx.hooks.sweep;
        t.ctx.hooks.sweep = async () => { bAtSweep = Boolean(await waitingRow(b.ref)); return realSweep(); };
        let due;
        try { due = await t.ctx.expireSweep(); } finally { t.ctx.hooks.retire = realRetire; t.ctx.hooks.sweep = realSweep; a.c.stop(); b.c.stop(); }
        assert.ok(due.some((r) => r.id === a.share.id) && due.some((r) => r.id === b.share.id));
        assert.deepStrictEqual([connectedAtCleanup[a.share.id], connectedAtCleanup[b.share.id]], [false, false], 'both computers were let go before either cleanup ran');
        assert.strictEqual(bAtSweep, false, 'the other share\'s body went at its close, before the webhook sweep, though this one\'s cleanup failed');
        assert.strictEqual(await db.maybe('SELECT id FROM hook_requests WHERE id = $1', [a.ref]), null, 'and the sweep dropped the failed one\'s');
    });

    await check('every close path drops the payloads in the closing statement itself, with no cleanup after it: owner, party, report, deadline, any UPDATE, address removal, erasure', async () => {
        const db = t.ctx.s.db;
        const staff = t.network.addUser('staff_close_paths', { role: 'admin' });
        const open = async (label) => {
            const sh = await t.makeShare(alex, { label, port: app.port });
            const h = (await t.get(`/api/v1/shares/${sh.share.id}/hooks`, { as: alex, json: { path: `/webhooks/${label}` } })).json().hook;
            const post = async (n) => (await t.get(`/h/${h.id}`, { method: 'POST', body: JSON.stringify({ n, secret: 'payload' }), headers: { 'x-github-event': 'push' } })).json().id;
            const waiting = await post(1);
            const admitted = await post(2);
            assert.ok(await t.ctx.hooks.request(admitted), 'a handoff in flight');
            return { share: sh.share, hook: h, waiting, admitted };
        };
        const row = (ref) => db.maybe('SELECT length(body)::int AS n, headers FROM hook_requests WHERE id = $1', [ref]);
        const payloadGone = async (x, how) => {
            assert.strictEqual(await row(x.waiting), null, `${how}: the waiting webhook is dropped`);
            const r = await row(x.admitted);
            assert.ok(r, `${how}: the in-flight one keeps its payload-free row for its answer`);
            assert.deepStrictEqual([r.n, r.headers], [0, []], `${how}: its body and provider headers are gone`);
        };
        const paths = {
            owner: async (x) => assert.strictEqual((await t.get(`/api/v1/shares/${x.share.id}`, { as: alex, method: 'DELETE' })).status, 200),
            party: async (x) => {
                await db.exec("UPDATE shares SET party_slug = 'party-closepath', node_id = 'lnk_closepath' WHERE id = $1", [x.share.id]);
                assert.strictEqual((await t.ctx.shares.closeParty(await t.ctx.shares.get(x.share.id), 'lnk_closepath')).status, 'revoked');
            },
            report: async (x) => {
                const { id } = await t.ctx.shares.report({ host: x.share.host, reason: 'abuse' });
                assert.strictEqual((await t.ctx.shares.handleReport({ subject: staff.subject, role: 'admin' }, id, 'close')).share.status, 'revoked');
            },
            deadline: async (x) => {
                await db.exec("UPDATE shares SET expires_at = now() - interval '1 second' WHERE id = $1", [x.share.id]);
                assert.ok((await t.ctx.expireSweep()).some((r) => r.id === x.share.id));
            },
            // A close path written later, or a close done by hand: the database still does it.
            anyUpdate: async (x) => { await db.exec("UPDATE shares SET status = 'revoked' WHERE id = $1", [x.share.id]); },
            addressByHand: async (x) => { await db.exec("UPDATE share_hooks SET status = 'removed' WHERE id = $1", [x.hook.id]); },
        };
        // The code's own cleanup after each close fails throughout: what is left is the database's guarantee alone.
        const realRetire = t.ctx.hooks.retire;
        const realSweep = t.ctx.hooks.sweep;
        t.ctx.hooks.retire = async () => { throw new Error('synthetic'); };
        t.ctx.hooks.sweep = async () => { throw new Error('synthetic'); };
        const closing = [];
        try {
            for (const [how, close] of Object.entries(paths)) {
                const x = await open(`closepath-${how.toLowerCase()}`);
                closing.push(x);
                await close(x);
                await payloadGone(x, how);
            }
        } finally { t.ctx.hooks.retire = realRetire; t.ctx.hooks.sweep = realSweep; }
        // The share whose address alone was removed is still open: closed here, like the others.
        for (const x of closing) await db.exec("UPDATE shares SET status = 'revoked' WHERE id = $1 AND status = 'active'", [x.share.id]);
        // Erasing the account deletes the share, and its webhooks with it.
        const erased = await open('closepath-erased');
        await db.exec('DELETE FROM shares WHERE id = $1', [erased.share.id]);
        assert.strictEqual(await row(erased.waiting), null, 'erased: the waiting one is gone');
        assert.strictEqual(await row(erased.admitted), null, 'erased: the in-flight one too');
        // An open share and an open address are untouched by any other change to them.
        const kept = await open('closepath-open');
        await db.exec("UPDATE shares SET note = 'still open', status = 'active' WHERE id = $1", [kept.share.id]);
        await db.exec("UPDATE share_hooks SET label = 'still open', status = 'active' WHERE id = $1", [kept.hook.id]);
        assert.ok((await row(kept.waiting)).n > 0, 'an open share keeps its waiting body');
        assert.ok((await t.ctx.hooks.request(kept.waiting)).body.toString().includes('payload'));
        await t.get(`/api/v1/shares/${kept.share.id}`, { as: alex, method: 'DELETE' });
    });

    await check('a deadline inside the sweep\'s 30 seconds gets a run of its own at that moment: the share closes on time and its waiting body goes', async () => {
        const db = t.ctx.s.db;
        const sh = await t.makeShare(alex, { label: 'deadline-run', port: app.port });
        const h = (await t.get(`/api/v1/shares/${sh.share.id}/hooks`, { as: alex, json: { path: '/webhooks/deadline-run' } })).json().hook;
        const ref = (await t.get(`/h/${h.id}`, { method: 'POST', body: '{"due":1}' })).json().id;
        const far = await t.makeShare(alex, { label: 'deadline-far', port: app.port });
        await db.exec("UPDATE shares SET expires_at = now() + interval '10 minutes' WHERE id = $1", [far.share.id]);
        await t.ctx.expireSweep();
        assert.strictEqual(t.ctx.deadlineRun, null, 'a deadline past the next sweep needs no run of its own');
        await db.exec("UPDATE shares SET expires_at = now() + interval '5 seconds' WHERE id = $1", [sh.share.id]);
        await t.ctx.expireSweep();
        const run = t.ctx.deadlineRun;
        assert.ok(run && run.inMs > 0 && run.inMs <= 5100, `armed for the deadline (${run && run.inMs} ms)`);
        // Its moment comes (the deadline moved to just past, rather than waiting here): the run closes it at once.
        await db.exec("UPDATE shares SET expires_at = now() - interval '1 millisecond' WHERE id = $1", [sh.share.id]);
        const due = await run.fire();
        assert.ok(due.some((r) => r.id === sh.share.id), 'closed by its own run');
        assert.strictEqual((await t.ctx.shares.get(sh.share.id)).status, 'revoked');
        assert.strictEqual(await db.maybe('SELECT id FROM hook_requests WHERE id = $1', [ref]), null, 'its waiting body went with it');
        assert.strictEqual(t.ctx.deadlineRun, null, 'nothing else is due soon');
        await t.get(`/api/v1/shares/${far.share.id}`, { as: alex, method: 'DELETE' });
    });

    await check('past the owner\'s deadline, before the sweep marks the share closed: no waiting body reaches its connected computer', async () => {
        const db = t.ctx.s.db;
        const brief = await t.makeShare(alex, { label: 'deadline', port: app.port });
        const h = (await t.get(`/api/v1/shares/${brief.share.id}/hooks`, { as: alex, json: { path: '/webhooks/deadline' } })).json().hook;
        const c = t.client({ key: brief.key, port: app.port });
        await c.ready();
        const ref = (await t.get(`/h/${h.id}`, { method: 'POST', body: '{"late":1}' })).json().id;
        const env = (await db.one("SELECT envelope FROM service_outbox WHERE envelope->'payload'->>'body_ref' = $1", [ref])).envelope;
        await db.exec(`INSERT INTO hook_requests (id, hook_id, method, headers, body, received_at, expires_at)
                       VALUES ('hb_deadline_legacy001', $1, 'POST', '[]'::jsonb, $2::bytea, now(), now() + interval '72 hours')`, [h.id, Buffer.from('plain past the deadline')]);
        await db.exec("UPDATE shares SET expires_at = now() - interval '1 second' WHERE id = $1", [brief.share.id]);
        assert.strictEqual(await db.value('SELECT status FROM shares WHERE id = $1', [brief.share.id]), 'active', 'the sweep has not run yet');
        assert.strictEqual(await t.ctx.hooks.request(ref), null, 'its time is up: the body is no one\'s to receive');
        assert.deepStrictEqual((await deliver(env)).json(), { gone: true }, 'Events\' retry finds it gone');
        assert.strictEqual(app.seen.filter((x) => x.url === '/webhooks/deadline').length, 0, 'the app got nothing');
        assert.strictEqual(await t.ctx.hooks.sealLegacy(), 0, 'a body past the deadline is not rewritten');
        assert.deepStrictEqual(await t.ctx.hooks.retire(), { emptied: 0, dropped: 2 }, 'both waiting bodies are dropped');
        assert.strictEqual(Number(await db.value('SELECT count(*)::int FROM hook_requests WHERE hook_id = $1', [h.id])), 0);
        c.stop();
    });

    await check('a failure logged while the other path delivers the webhook never shows as its latest status', async () => {
        const s = t.ctx.s;
        const h = (await t.get(`/api/v1/shares/${made.share.id}/hooks`, { as: alex, json: { path: '/webhooks/race' } })).json().hook;
        const ref = (await t.get(`/h/${h.id}`, { method: 'POST', body: '{"race":1}' })).json().id;
        // The other path settles the webhook right after fail() has checked it, as soon as the database lets it.
        let armed = false;
        let other = null;
        const spy = (q) => {
            const real = q.maybe;
            q.maybe = async (text, values) => {
                const out = await real.call(q, text, values);
                if (armed && /owner_subject, local_path FROM share_hooks/.test(text)) {
                    armed = false;
                    other = s.db.detached(() => t.ctx.hooks.settle(ref, 204));
                    if (!s.db.inTransaction()) await other;
                }
                return out;
            };
            return q;
        };
        const realMaybe = s.db.maybe;
        const realTx = s.tx;
        spy(s.db);
        s.tx = (fn) => realTx((q) => fn(spy(q)));
        try {
            armed = true;
            await t.ctx.hooks.fail(ref, 502, 'synthetic bad gateway');
            assert.ok(other, 'the other path ran in between');
            assert.strictEqual(await other, true, 'and delivered it');
        } finally { s.db.maybe = realMaybe; s.tx = realTx; }
        const now = (await t.get(`/api/v1/shares/${made.share.id}/hooks`, { as: alex })).json().hooks.find((x) => x.id === h.id);
        assert.deepStrictEqual([now.delivered, now.last_status], [1, 204], 'the owner sees the delivery as the latest status');
        assert.strictEqual(now.deliveries[0].status, 204, 'newest first: the delivery');
        assert.strictEqual(await t.ctx.hooks.fail(ref, 502, 'late'), false, 'and no failure after it');
        await t.get(`/api/v1/shares/${made.share.id}/hooks/${h.id}`, { as: alex, method: 'DELETE' });
    });

    await check('at the owner\'s deadline the address refuses a webhook (410), also when the deadline or a removal lands between the lookup and the commit', async () => {
        const db = t.ctx.s.db;
        const brief = await t.makeShare(alex, { label: 'intake', port: app.port });
        const h = (await t.get(`/api/v1/shares/${brief.share.id}/hooks`, { as: alex, json: { path: '/webhooks/intake' } })).json().hook;
        const h2 = (await t.get(`/api/v1/shares/${brief.share.id}/hooks`, { as: alex, json: { path: '/webhooks/intake2' } })).json().hook;
        const stale = await t.ctx.hooks.get(h.id);   // what the route read before the deadline
        await db.exec("UPDATE shares SET expires_at = now() - interval '1 second' WHERE id = $1", [brief.share.id]);
        assert.strictEqual(await db.value('SELECT status FROM shares WHERE id = $1', [brief.share.id]), 'active', 'the sweep has not run yet');
        const r = await t.get(`/h/${h.id}`, { method: 'POST', body: '{"late":1}' });
        assert.strictEqual(r.status, 410, r.text);
        await assert.rejects(t.ctx.hooks.receive(stale, { method: 'POST', headers: {}, body: '{"late":2}' }), (e) => e.status === 410 && e.code === 'gone');
        assert.strictEqual(Number(await db.value('SELECT count(*)::int FROM hook_requests WHERE hook_id = $1', [h.id])), 0, 'nothing kept that the retirement would drop');
        assert.strictEqual(Number(await db.value("SELECT count(*)::int FROM service_outbox WHERE envelope->'payload'->>'hook_id' = $1", [h.id])), 0, 'and nothing published');
        await db.exec('UPDATE shares SET expires_at = NULL WHERE id = $1', [brief.share.id]);
        const staleH2 = await t.ctx.hooks.get(h2.id);
        await t.get(`/api/v1/shares/${brief.share.id}/hooks/${h2.id}`, { as: alex, method: 'DELETE' });
        await assert.rejects(t.ctx.hooks.receive(staleH2, { method: 'POST', headers: {}, body: '{"removed":1}' }), (e) => e.status === 404);
        assert.strictEqual(Number(await db.value('SELECT count(*)::int FROM hook_requests WHERE hook_id = $1', [h2.id])), 0);
        const ok = await t.get(`/h/${h.id}`, { method: 'POST', body: '{"open":1}' });
        assert.strictEqual(ok.status, 202, 'without a deadline it is taken again');
    });

    await check('a deadline crossed while a webhook is being queued refuses it at the commit: no row, event or counter left, and an accepted one keeps its arrival', async () => {
        const H = 3600_000;
        const s = t.ctx.s;
        const db = s.db;
        const brief = await t.makeShare(alex, { label: 'admission', port: app.port });
        const h = (await t.get(`/api/v1/shares/${brief.share.id}/hooks`, { as: alex, json: { path: '/webhooks/admission' } })).json().hook;
        await db.exec("UPDATE shares SET expires_at = now() + interval '1 hour' WHERE id = $1", [brief.share.id]);
        const state = async () => ({
            rows: Number(await db.value('SELECT count(*)::int FROM hook_requests WHERE hook_id = $1', [h.id])),
            events: Number(await db.value("SELECT count(*)::int FROM service_outbox WHERE envelope->'payload'->>'hook_id' = $1", [h.id])),
            counter: (await t.ctx.hooks.get(h.id)).received,
            last: (await t.ctx.hooks.get(h.id)).last_received_at,
        });
        // The clock jumps by `by` right after the webhook's row is written, inside receive()'s transaction.
        const during = async (by, fn) => {
            const realTx = s.tx;
            s.tx = (f) => realTx((q) => {
                const real = q.exec;
                q.exec = async (text, values) => {
                    const out = await real.call(q, text, values);
                    if (/INSERT INTO hook_requests/.test(text)) skew = by;
                    return out;
                };
                return f(q);
            });
            try { return await fn(); } finally { s.tx = realTx; skew = 0; }
        };
        const before = await state();
        const r = await during(2 * H, () => t.get(`/h/${h.id}`, { method: 'POST', body: '{"during":1}' }));
        assert.strictEqual(r.status, 410, `the deadline passed before the commit: refused, not acknowledged: ${r.text}`);
        assert.deepStrictEqual(await state(), before, 'no row, no event, no counter change');
        const fresh = await t.ctx.hooks.get(h.id);
        await during(2 * H, () => assert.rejects(t.ctx.hooks.receive(fresh, { method: 'POST', headers: {}, body: '{"during":2}' }), (e) => e.status === 410 && e.code === 'gone'));
        assert.deepStrictEqual(await state(), before, 'and none through receive() either');
        // Without a deadline, a webhook whose own 72 hours ran out before its commit is not kept either: try again.
        await db.exec('UPDATE shares SET expires_at = NULL WHERE id = $1', [brief.share.id]);
        const stale = await during(72 * H + 60_000, () => t.get(`/h/${h.id}`, { method: 'POST', body: '{"during":3}' }));
        assert.strictEqual(stale.status, 503, stale.text);
        assert.strictEqual(stale.headers.get('retry-after'), '30');
        assert.deepStrictEqual(await state(), before);
        // A clock that moves without reaching either: kept, dated by its arrival, not by its commit.
        await db.exec("UPDATE shares SET expires_at = now() + interval '1 hour' WHERE id = $1", [brief.share.id]);
        const sent = Date.now();
        const ok = await during(30 * 60_000, () => t.get(`/h/${h.id}`, { method: 'POST', body: '{"during":4}' }));
        assert.strictEqual(ok.status, 202, ok.text);
        const row = await db.one('SELECT received_at, expires_at FROM hook_requests WHERE id = $1', [ok.json().id]);
        const arrived = new Date(row.received_at).getTime();
        assert.ok(arrived >= sent && arrived < sent + 10 * 60_000, 'the arrival is when it came in');
        assert.strictEqual(new Date(row.expires_at).getTime(), arrived + 72 * H, 'its 72 hours run from the arrival');
        const after = await state();
        assert.deepStrictEqual([after.rows, after.events, after.counter], [1, 1, before.counter + 1]);
        assert.strictEqual(Date.parse(after.last), arrived);
        await t.get(`/api/v1/shares/${brief.share.id}/hooks/${h.id}`, { as: alex, method: 'DELETE' });
    });

    await check('the owner\'s deadline is decided at the commit itself: past it by then, 410 with no row, event or counter, even when every earlier check passed', async () => {
        const H = 3600_000;
        const db = t.ctx.s.db;
        const brief = await t.makeShare(alex, { label: 'commit', port: app.port });
        const h = (await t.get(`/api/v1/shares/${brief.share.id}/hooks`, { as: alex, json: { path: '/webhooks/commit' } })).json().hook;
        const state = async () => {
            const view = await t.ctx.hooks.get(h.id);
            return {
                rows: Number(await db.value('SELECT count(*)::int FROM hook_requests WHERE hook_id = $1', [h.id])),
                events: Number(await db.value("SELECT count(*)::int FROM service_outbox WHERE envelope->'payload'->>'hook_id' = $1", [h.id])),
                counter: view.received,
                last: view.last_received_at,
            };
        };
        // The share's deadline passed a second ago by the clock it is set and swept by. Connect's last reading of its own
        // clock is an hour behind that: the time between its last check and the commit, made long. Every check before
        // the commit (the route's, receive()'s early and late ones) sees the deadline ahead.
        await db.exec("UPDATE shares SET expires_at = now() - interval '1 second' WHERE id = $1", [brief.share.id]);
        const before = await state();
        skew = -H;
        try {
            const r = await t.get(`/h/${h.id}`, { method: 'POST', body: '{"commit":1}' });
            assert.strictEqual(r.status, 410, `past the deadline at the commit: refused, not acknowledged: ${r.text}`);
            assert.strictEqual(r.json().error, 'gone');
            assert.deepStrictEqual(await state(), before, 'no row, no event, no counter or last-received change');
            const fresh = await t.ctx.hooks.get(h.id);
            await assert.rejects(t.ctx.hooks.receive(fresh, { method: 'POST', headers: {}, body: '{"commit":2}' }), (e) => e.status === 410 && e.code === 'gone');
            assert.deepStrictEqual(await state(), before, 'and none through receive() either');
            // Before the deadline at the commit: taken, dated by its arrival as Connect saw it, not by the commit.
            await db.exec("UPDATE shares SET expires_at = now() + interval '1 hour' WHERE id = $1", [brief.share.id]);
            const sent = Date.now() + skew;
            const ok = await t.get(`/h/${h.id}`, { method: 'POST', body: '{"commit":3}' });
            assert.strictEqual(ok.status, 202, ok.text);
            const row = await db.one('SELECT received_at, expires_at FROM hook_requests WHERE id = $1', [ok.json().id]);
            const arrived = new Date(row.received_at).getTime();
            assert.ok(arrived >= sent && arrived < sent + 10 * 60_000, 'the arrival is Connect\'s, as it came in');
            assert.strictEqual(new Date(row.expires_at).getTime(), arrived + 72 * H, 'its 72 hours run from the arrival');
            const after = await state();
            assert.deepStrictEqual([after.rows, after.events, after.counter], [1, 1, before.counter + 1]);
            assert.strictEqual(Date.parse(after.last), arrived);
        } finally {
            skew = 0;
            await t.ctx.shares.revoke({ subject: brief.share.owner_subject }, brief.share.id);
        }
    });

    await check('a deadline crossed between the lookup and the handoff holds the webhook back, on Events\' path and on connect', async () => {
        const db = t.ctx.s.db;
        const brief = await t.makeShare(alex, { label: 'handoff', port: app.port });
        const h = (await t.get(`/api/v1/shares/${brief.share.id}/hooks`, { as: alex, json: { path: '/webhooks/handoff' } })).json().hook;
        const c = t.client({ key: brief.key, port: app.port });
        await c.ready();
        const post = async (body) => {
            const ref = (await t.get(`/h/${h.id}`, { method: 'POST', body })).json().id;
            return { ref, env: (await db.one("SELECT envelope FROM service_outbox WHERE envelope->'payload'->>'body_ref' = $1", [ref])).envelope };
        };
        const seen = () => app.seen.filter((x) => x.url === '/webhooks/handoff').length;
        // The share's time is up while the route looks the share up, after request() found the webhook deliverable.
        const first = await post('{"n":1}');
        const realGet = t.ctx.shares.get;
        t.ctx.shares.get = async (id) => {
            t.ctx.shares.get = realGet;
            await db.exec("UPDATE shares SET expires_at = now() - interval '1 second' WHERE id = $1", [id]);
            return realGet(id);
        };
        try { assert.deepStrictEqual((await deliver(first.env)).json(), { gone: true }); } finally { t.ctx.shares.get = realGet; }
        assert.strictEqual(seen(), 0, 'the app got nothing');
        // The clock reaches the deadline after the last recheck: the handoff itself holds it back.
        await db.exec("UPDATE shares SET expires_at = now() + interval '1 hour' WHERE id = $1", [brief.share.id]);
        const second = await post('{"n":2}');
        const realLive = t.ctx.hooks.live;
        t.ctx.hooks.live = async (ref) => { const until = await realLive(ref); if (until != null) skew = until - Date.now(); return until; };
        try { assert.deepStrictEqual((await deliver(second.env)).json(), { gone: true }); } finally { t.ctx.hooks.live = realLive; skew = 0; }
        assert.strictEqual(seen(), 0, 'the app got nothing');
        // Handed over on connect: the deadline passes right after each lookup.
        await post('{"n":3}');
        const realRequest = t.ctx.hooks.request;
        t.ctx.hooks.request = async (ref) => { const q = await realRequest(ref); if (q) skew = q.until - Date.now(); return q; };
        try { assert.strictEqual(await t.ctx.deliverWaiting(await t.ctx.shares.get(brief.share.id)), 0); } finally { t.ctx.hooks.request = realRequest; skew = 0; }
        assert.strictEqual(seen(), 0, 'the app got nothing');
        assert.strictEqual(await t.ctx.deliverWaiting(await t.ctx.shares.get(brief.share.id)), 3, 'before the deadline all three, still waiting, go');
        c.stop();
    });

    await check('a receipt is dated by its attempt, apart from the arrival: retries sort by when they ran, and each is kept 72 hours from then', async () => {
        const H = 3600_000;
        const db = t.ctx.s.db;
        const h = (await t.get(`/api/v1/shares/${made.share.id}/hooks`, { as: alex, json: { path: '/webhooks/receipts' } })).json().hook;
        const early = (await t.get(`/h/${h.id}`, { method: 'POST', body: '{"n":1}' })).json().id;
        const arrived = new Date((await db.one('SELECT received_at FROM hook_requests WHERE id = $1', [early])).received_at).toISOString();
        const hours = (d) => Math.round((Date.parse(d.created_at) - Date.parse(arrived)) / H);
        const log = async () => (await t.ctx.hooks.deliveries(made.share.id, h.id)).map((d) => [d.request_id, d.status, hours(d)]);
        let later;
        try {
            skew = H;
            later = (await t.ctx.hooks.receive(await t.ctx.hooks.get(h.id), { method: 'POST', headers: {}, body: '{"n":2}' })).ref;
            assert.strictEqual(await t.ctx.hooks.fail(later, 502, 'the later one, first try'), true);
            skew = 70 * H;
            assert.strictEqual(await t.ctx.hooks.fail(early, 503, 'the early one, retried'), true);
            skew = 71 * H;
            assert.strictEqual(await t.ctx.hooks.settle(early, 204), true);
            assert.deepStrictEqual(await log(), [[early, 204, 71], [early, 503, 70], [later, 502, 1]], 'newest attempt first');
            const [done] = await t.ctx.hooks.deliveries(made.share.id, h.id);
            assert.strictEqual(done.received_at, arrived, 'the provider\'s arrival is kept as it was');
            assert.strictEqual(done.delivered_at, done.created_at, 'delivered when the attempt ran');
            skew = 72 * H + 60_000;
            await t.ctx.hooks.sweep();
            assert.deepStrictEqual(await log(), [[early, 204, 71], [early, 503, 70], [later, 502, 1]], 'past the arrival\'s 72 hours, the fresh receipts stay');
            skew = 73 * H + 60_000;
            await t.ctx.hooks.sweep();
            assert.deepStrictEqual(await log(), [[early, 204, 71], [early, 503, 70]], 'each goes 72 hours after its own attempt');
        } finally { skew = 0; }
        await t.get(`/api/v1/shares/${made.share.id}/hooks/${h.id}`, { as: alex, method: 'DELETE' });
    });

    await check('the page: make one with a plain form', async () => {
        const r = await t.get(`/shares/${made.share.id}/hooks`, { as: alex, method: 'POST', form: { path: '/hooks/stripe', label: 'Stripe' } });
        assert.strictEqual(r.status, 201, r.text);
        assert.match(r.text, /Webhook address made/);
        assert.match(r.text, /localhost:\d+\/hooks\/stripe · Stripe/);
    });

    await t.close();
    await app.close();
    done();
})().catch((e) => { console.error(e); process.exit(1); });
