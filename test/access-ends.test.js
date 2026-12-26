'use strict';
/**
 * Taking access away ends it at once, also for what is already open (plan 287): a live event stream and a WebSocket
 * through the real client (public/ov-connect.js). The owner taking a person off the share (the API and the share
 * page's form) ends that person's open stream and socket; the people still allowed keep theirs; a request that was
 * let in on the rule from before the change, while the change was being saved, is not let through; an older change
 * arriving after a newer one does not bring anyone back; closing the share ends everyone's.
 */
const assert = require('assert');
const http = require('http');
const net = require('net');
const { boot } = require('./helpers/boot');
const { check, done } = require('./helpers/check');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** A local app that never stops talking: /live sends an event every 30 ms; an upgrade echoes. */
function startLiveApp() {
    return new Promise((resolve) => {
        const server = http.createServer((req, res) => {
            if (req.url === '/live') {
                res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
                let n = 0;
                const iv = setInterval(() => res.write(`data: tick ${++n}\n\n`), 30);
                res.on('close', () => clearInterval(iv));
                return;
            }
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ user: req.headers['x-openvibe-user'] || null }));
        });
        server.on('upgrade', (req, socket) => {
            socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: echo\r\nConnection: Upgrade\r\n\r\n');
            socket.on('data', (d) => socket.write(Buffer.concat([Buffer.from('echo:'), d])));
            socket.on('error', () => {});
        });
        const sockets = new Set();
        server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
        server.listen(0, '127.0.0.1', () => resolve({ port: server.address().port, close: () => new Promise((r) => { for (const s of sockets) s.destroy(); server.close(r); }) }));
    });
}

(async () => {
    const t = await boot();
    const app = await startLiveApp();
    const alex = t.network.addUser('alex');
    const bob = t.network.addUser('bob');
    const cara = t.network.addUser('cara');
    const made = await t.makeShare(alex, { label: 'desk', port: app.port, mode: 'named', named: ['bob', 'cara'] });
    const host = made.share.host;
    const client = t.client({ key: made.key, port: app.port });
    await client.ready();

    /** An open event stream: resolves once the first event is in; .ended resolves when it stops. */
    function stream(cookie) {
        return new Promise((resolve, reject) => {
            const req = http.request({ host: '127.0.0.1', port: t.port, path: '/live', headers: { host, cookie, accept: 'text/event-stream' } }, (res) => {
                if (res.statusCode !== 200) { reject(new Error(`stream answered ${res.statusCode}`)); return; }
                const s = { events: 0, closed: false };
                s.ended = new Promise((r) => { res.on('close', () => { s.closed = true; r(); }); res.on('error', () => {}); });
                res.on('data', () => { if (++s.events === 1) resolve(s); });
            });
            req.on('error', () => {});
            req.end();
        });
    }
    /** An open WebSocket-style pipe: resolves after one echo; .say(text) → the echo or null; .ended resolves on close. */
    function socket(cookie) {
        return new Promise((resolve, reject) => {
            const s = net.connect(t.port, '127.0.0.1', () => s.write(`GET /ws HTTP/1.1\r\nHost: ${host}\r\nConnection: Upgrade\r\nUpgrade: echo\r\nAccept: application/json\r\nCookie: ${cookie}\r\n\r\n`));
            let got = '';
            const p = { head: '', closed: false };
            p.ended = new Promise((r) => s.on('close', () => { p.closed = true; r(); }));
            p.say = async (text) => { const from = got.length; if (p.closed) return null; s.write(text); for (let i = 0; i < 50 && !p.closed; i++) { if (got.slice(from).includes(`echo:${text}`)) return true; await sleep(10); } return null; };
            s.on('error', () => {});
            s.on('data', (d) => { got += d; });
            p.raw = () => got;
            (async () => {
                for (let i = 0; i < 300 && !got.includes('\r\n\r\n') && !p.closed; i++) await sleep(10);
                p.head = got.split('\r\n')[0] || '';
                if (!/^HTTP\/1\.1 101/.test(p.head)) { s.destroy(); resolve(p); return; }
                if (!await p.say('hello')) { reject(new Error('no echo')); return; }
                resolve(p);
            })();
        });
    }
    /** A socket that must have opened. */
    async function opened(cookie) { const p = await socket(cookie); assert.match(p.head, /^HTTP\/1\.1 101/, `the socket opened: ${JSON.stringify(p.raw().slice(0, 60))}`); return p; }
    const within = (p, ms) => Promise.race([p.then(() => true), sleep(ms).then(() => false)]);
    const named = (list) => t.get(`/api/v1/shares/${made.share.id}`, { as: alex, method: 'PATCH', json: { mode: 'named', named: list } });

    let bobCookie;
    let caraCookie;
    await check('bob and cara are in: a live stream and a socket each, through the real client', async () => {
        bobCookie = (await t.enter(bob, made.share)).cookie;
        caraCookie = (await t.enter(cara, made.share)).cookie;
        assert.ok(bobCookie && caraCookie);
        const r = await t.share(host, '/', { cookie: bobCookie, headers: { accept: 'application/json' } });
        assert.strictEqual(r.json().user, 'bob');
    });

    await check('the owner takes bob off (API): his open stream and socket end at once; cara keeps hers', async () => {
        const bobLive = await stream(bobCookie);
        const bobWs = await opened(bobCookie);
        const caraWs = await opened(caraCookie);
        const caraLive = await stream(caraCookie);
        const r = await named(['cara']);
        assert.strictEqual(r.status, 200, r.text);
        assert.ok(await within(bobLive.ended, 1000), 'bob\'s event stream ended');
        assert.ok(await within(bobWs.ended, 1000), 'bob\'s socket ended');
        assert.strictEqual(await bobWs.say('still here?'), null, 'nothing more reaches the app from bob');
        assert.strictEqual(caraWs.closed, false, 'cara is still allowed: her socket stays');
        assert.ok(await caraWs.say('after'), 'and still works');
        const before = caraLive.events;
        await sleep(120);
        assert.ok(!caraLive.closed && caraLive.events > before, 'cara\'s stream keeps coming');
        const again = await socket(bobCookie);
        assert.match(again.head, /^HTTP\/1\.1 401/, 'bob\'s old cookie opens nothing new');
        assert.strictEqual((await t.enter(bob, (await t.get(`/api/v1/shares/${made.share.id}`, { as: alex })).json().share)).status, 403, 'and the grant turns him away');
        caraCookie = (await t.enter(cara, made.share)).cookie;
    });

    await check('the share page\'s form does the same: cara taken off loses her open socket', async () => {
        const caraWs = await opened(caraCookie);
        // The form also carries what the share is for (main's #345): one save keeps the note and ends cara's socket.
        const r = await t.get(`/shares/${made.share.id}/policy`, { as: alex, form: { mode: 'named', named: 'bob', note: 'the desk at home' } });
        assert.strictEqual(r.status, 303, r.text.slice(0, 300));
        assert.ok(await within(caraWs.ended, 1000), 'cara\'s socket ended');
        const saved = (await t.get(`/api/v1/shares/${made.share.id}`, { as: alex })).json().share;
        assert.strictEqual(saved.note, 'the desk at home', 'the note typed in the same form was saved');
    });

    /** bob's socket reads the share, then waits while `during` runs (a change being saved), then carries on. */
    async function lateSocket(cookie, during) {
        const original = t.ctx.shares.byHost;
        let release;
        const held = new Promise((r) => { release = r; });
        let reading;
        const read = new Promise((r) => { reading = r; });
        t.ctx.proxy.forget(host);
        t.ctx.shares.byHost = async (h) => { const s = await original(h); reading(); await held; return s; };
        try {
            const pending = socket(cookie);
            await read;
            t.ctx.shares.byHost = original;
            await during();
            release();
            return await pending;
        } finally { t.ctx.shares.byHost = original; release(); }
    }

    await check('a socket let in on the old rule while the change was saved is not let through', async () => {
        const fresh = (await t.get(`/api/v1/shares/${made.share.id}`, { as: alex })).json().share;
        bobCookie = (await t.enter(bob, fresh)).cookie;
        const late = await lateSocket(bobCookie, async () => assert.strictEqual((await named(['cara'])).status, 200));
        assert.doesNotMatch(late.head, /^HTTP\/1\.1 101/, `the late socket was refused: ${JSON.stringify(late.raw().slice(0, 80))}`);
        assert.match(late.head, /^HTTP\/1\.1 401/);
    });

    await check('an older change told to the edge after a newer one does not let bob back in', async () => {
        const older = await t.ctx.shares.get(made.share.id);
        assert.strictEqual((await named(['bob', 'cara'])).status, 200);
        bobCookie = (await t.enter(bob, made.share)).cookie;
        const late = await lateSocket(bobCookie, async () => {
            assert.strictEqual((await named(['cara'])).status, 200);
            assert.strictEqual(t.ctx.proxy.policyChanged(older), 0, 'the late, older change ends nothing');
        });
        assert.match(late.head, /^HTTP\/1\.1 401/, `refused: ${JSON.stringify(late.raw().slice(0, 80))}`);
        assert.strictEqual((await t.share(host, '/', { cookie: bobCookie, headers: { accept: 'application/json' } })).status, 401, 'still out');
    });

    /**
     * bob opens something on the share as it was read before a change, and the change reaches the edge in the very next
     * turn after the late check let him in (right after the edge picks the tunnel), before what he opened is counted.
     * open(cookie) → its first answer.
     */
    async function changeRightAfterCheck(open) {
        assert.strictEqual((await named(['bob', 'cara'])).status, 200);
        const before = await t.ctx.shares.get(made.share.id);
        const cookie = (await t.enter(bob, before)).cookie;
        const tell = t.ctx.proxy.policyChanged;
        let newer = null;
        t.ctx.proxy.policyChanged = (s) => { newer = s; return 0; };
        try { assert.strictEqual((await named(['cara'])).status, 200); } finally { t.ctx.proxy.policyChanged = tell; }
        assert.ok(newer && newer.policy_version === before.policy_version + 1, 'the change was saved and is not told yet');
        const byHost = t.ctx.shares.byHost;
        const pick = t.ctx.tunnels.get;
        let told = false;
        t.ctx.proxy.forget(host);
        t.ctx.shares.byHost = async () => before;
        t.ctx.tunnels.get = (id) => {
            const tunnel = pick.call(t.ctx.tunnels, id);
            if (id === made.share.id && !told) { told = true; queueMicrotask(() => tell(newer)); }
            return tunnel;
        };
        try {
            return await open(cookie);
        } finally {
            t.ctx.shares.byHost = byHost;
            t.ctx.tunnels.get = pick;
            t.ctx.proxy.forget(host);
            assert.ok(told, 'the change was told in the turn after the check');
        }
    }
    /** The first answer to an event stream request: { status, res } (the caller ends it). */
    function answer(cookie) {
        return new Promise((resolve, reject) => {
            const req = http.request({ host: '127.0.0.1', port: t.port, path: '/live', headers: { host, cookie, accept: 'text/event-stream' } }, (res) => resolve({ status: res.statusCode, res }));
            req.on('error', reject);
            req.end();
        });
    }

    await check('a change told in the turn after the late check still keeps bob\'s new stream from opening', async () => {
        const got = await changeRightAfterCheck(answer);
        got.res.destroy();
        assert.strictEqual(got.status, 403, `the stream was refused, not opened (answered ${got.status})`);
    });

    await check('a change told in the turn after the late check still keeps bob\'s new socket from opening', async () => {
        const late = await changeRightAfterCheck(socket);
        assert.doesNotMatch(late.head, /^HTTP\/1\.1 101/, `the socket was refused, not opened: ${JSON.stringify(late.raw().slice(0, 80))}`);
        assert.match(late.head, /^HTTP\/1\.1 403/);
    });

    await check('closing the share ends every open stream and socket at once', async () => {
        caraCookie = (await t.enter(cara, made.share)).cookie;
        const alexCookie = (await t.enter(alex, made.share)).cookie;
        const caraLive = await stream(caraCookie);
        const alexWs = await opened(alexCookie);
        const r = await t.get(`/api/v1/shares/${made.share.id}`, { as: alex, method: 'DELETE' });
        assert.strictEqual(r.json().share.status, 'revoked');
        assert.ok(await within(caraLive.ended, 1000), 'the stream ended');
        assert.ok(await within(alexWs.ended, 1000), 'the owner\'s own socket ended too');
        assert.strictEqual((await t.share(host, '/', { cookie: alexCookie })).status, 410);
    });

    await t.close();
    await app.close();
    done();
})();
