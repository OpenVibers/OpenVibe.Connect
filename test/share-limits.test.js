'use strict';
// Share limits across replicas (plan new 10): a share's requests per minute and an owner's bytes per day are counted
// together by every process when CONNECT_SHARED_LIMITS is on, and in one process only when it is off (the default).
const assert = require('node:assert/strict');
const configLib = require('../server/config');
const { createShareLimits } = require('../server/edge/share-limits');
const { boot } = require('./helpers/boot');
const { check, done } = require('./helpers/check');

/**
 * One in-memory Valkey that several "replicas" share: the commands the share limits use, nothing more.
 *   state.down       every call fails at once
 *   state.hang       every call waits for an answer that never comes
 *   state.hold       'answer': a write is applied now and its answer waits; 'write': the write itself waits
 *                    (release() applies and answers the held ones, fail() drops them with an error)
 *   state.loseReply  the next n writes are applied, then their answer is lost (an error)
 */
function fakeValkey({ prefix = 'ov:connect:' } = {}) {
    const data = new Map();
    const state = { down: false, hang: false, hold: null, loseReply: 0, calls: 0, held: [] };
    const num = (k) => Number(data.get(k) || 0);
    function run(write, apply) {
        state.calls++;
        if (state.down) return Promise.reject(new Error('connection refused'));
        if (state.hang) return new Promise(() => {});
        if (write && state.hold === 'write') return new Promise((resolve, reject) => state.held.push({ ok: () => resolve(apply()), fail: reject }));
        const out = apply();
        if (write && state.loseReply > 0) { state.loseReply--; return Promise.reject(new Error('connection reset')); }
        if (write && state.hold === 'answer') return new Promise((resolve, reject) => state.held.push({ ok: () => resolve(out), fail: reject }));
        return Promise.resolve(out);
    }
    const client = {
        defineCommand(name) {
            if (name === 'ovShareBytes') {
                // server/edge/share-limits.js' script: keep this replica's larger running total, answer the sum.
                client[name] = (n, key, field, value) => run(true, () => {
                    const h = data.get(key) instanceof Map ? data.get(key) : new Map();
                    data.set(key, h);
                    const cur = Math.max(Number(h.get(field) || 0), Number(value));
                    if (cur > 0) h.set(field, cur);
                    let sum = 0; for (const v of h.values()) sum += v;
                    return [String(sum), String(cur)];
                });
                return;
            }
            // openvibe-sdk/limits' check-every-window-then-count script.
            client[name] = (n, ...rest) => run(false, () => {
                const keys = rest.slice(0, n); const argv = rest.slice(n);
                let worst = 0; let wr = -1;
                keys.forEach((k, i) => { if (num(k) >= Number(argv[i * 3])) { const r = Number(argv[i * 3 + 2]); if (r > wr) { worst = i + 1; wr = r; } } });
                if (worst) return [worst, wr];
                for (const k of keys) data.set(k, num(k) + 1);
                return [0];
            });
        },
        get(k) { return run(false, () => (data.has(k) ? String(data.get(k)) : null)); },
        incrby(k, n) { return run(true, () => { data.set(k, num(k) + Number(n)); return num(k); }); },
        expire() { return run(false, () => 1); },
    };
    const release = () => { for (const h of state.held.splice(0)) h.ok(); };
    const fail = () => { for (const h of state.held.splice(0)) h.fail(new Error('connection reset')); };
    /** Every byte Valkey holds for an owner's day, whatever shape the key has. */
    function bytesOf(day, owner) {
        let total = 0;
        for (const [k, v] of data) {
            if (!k.endsWith(`bytes:${day}:${owner}`)) continue;
            total += v instanceof Map ? [...v.values()].reduce((a, b) => a + b, 0) : Number(v);
        }
        return total;
    }
    const valkey = {
        client, prefix, key: (...parts) => prefix + parts.join(':'),
        async ready() { return state.down || state.hang ? { ok: false, error: 'valkey: connection refused' } : { ok: true, detail: { store: 'valkey' } }; },
    };
    return { valkey, state, data, release, fail, bytesOf };
}

/** Timers the test fires by hand: the bound on a Valkey wait passes only when fire() says so. */
function manualTimers() {
    const pending = new Set();
    return {
        setTimer(fn) { const t = { fn }; pending.add(t); return t; },
        clearTimer(t) { pending.delete(t); },
        fire() { const due = [...pending]; pending.clear(); for (const t of due) t.fn(); return due.length; },
    };
}
const turn = async (n = 5) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };

const config = (env = {}) => configLib.load({ NODE_ENV: 'test', CONNECT_REQUESTS_PER_MINUTE: '3', CONNECT_BYTES_PER_DAY: String(1024 * 1024), ...env });
const share = { id: 'shr_one', owner_subject: 'sub_alex' };
const quiet = { warn() {} };
const K = 1024;

(async () => {
    let clock = Date.parse('2026-12-21T10:00:05Z');
    const now = () => clock;
    const on = (valkey, extra = {}) => createShareLimits({ config: config({ CONNECT_SHARED_LIMITS: '1' }), valkey, now, log: quiet, ...manualTimers(), ...extra });

    await check('the switch is off by default and on with CONNECT_SHARED_LIMITS=1', async () => {
        assert.equal(config().shares.sharedLimits, false);
        assert.equal(config({ CONNECT_SHARED_LIMITS: '1' }).shares.sharedLimits, true);
    });

    await check('off: each process counts alone, so two processes allow twice the minute (single-process only)', async () => {
        const { valkey, state } = fakeValkey();
        const a = createShareLimits({ config: config(), valkey, now });
        const b = createShareLimits({ config: config(), valkey, now });
        assert.equal(a.scope, 'process');
        for (let i = 0; i < 3; i++) { assert.equal(await a.overRate(share), false); assert.equal(await b.overRate(share), false); }
        assert.equal(await a.overRate(share), true);
        a.addBytes('sub_alex', 1024 * K);
        assert.equal(await a.overBytes('sub_alex'), true);
        assert.equal(await b.overBytes('sub_alex'), false);
        assert.equal(state.calls, 0, 'nothing reaches Valkey while the switch is off');
    });

    await check('on: two replicas share one minute of requests for a share', async () => {
        const { valkey } = fakeValkey();
        const a = on(valkey);
        const b = on(valkey);
        assert.equal(a.scope, 'shared');
        assert.equal(await a.overRate(share), false);
        assert.equal(await b.overRate(share), false);
        assert.equal(await a.overRate(share), false);
        assert.equal(await b.overRate(share), true, 'the fourth request, on the other replica, is over');
        assert.equal(await a.overRate(share), true);
        assert.equal(await a.overRate({ ...share, id: 'shr_two' }), false, 'another share has its own minute');
        clock += 60_000;
        assert.equal(await b.overRate(share), false, 'the next minute opens again');
        await a.stop(); await b.stop();
    });

    await check('on: an owner\'s daily bytes add up across replicas and close every replica', async () => {
        const { valkey } = fakeValkey();
        const a = on(valkey);
        const b = on(valkey);
        a.addBytes('sub_alex', 600 * K);
        await a.sync();
        assert.equal(await b.overBytes('sub_alex'), false);
        b.addBytes('sub_alex', 500 * K);
        assert.equal(await b.overBytes('sub_alex'), true, 'what B moved plus what A pushed is over the day');
        await b.sync();
        clock += 1000;
        assert.equal(await a.overBytes('sub_alex'), true, 'A reads the shared total within a second');
        assert.equal(await a.overBytes('sub_kim'), false, 'another owner is not affected');
        clock = Date.parse('2026-12-22T00:00:01Z');
        assert.equal(await a.overBytes('sub_alex'), false, 'a new UTC day opens again');
        await a.stop(); await b.stop();
    });

    await check('on: ordinary counts agree: a write whose answer is still on its way is not counted twice', async () => {
        clock = Date.parse('2026-12-22T09:00:00Z');
        const { valkey, state, release, bytesOf } = fakeValkey();
        const a = on(valkey);
        const b = on(valkey);
        state.hold = 'answer';
        a.addBytes('sub_alex', 600 * K);
        const pushing = a.sync();
        await turn();
        assert.equal(await a.overBytes('sub_alex'), false, '600 KiB moved is 600 KiB, not 600 KiB in Valkey plus 600 KiB on its way');
        state.hold = null;
        release();
        await pushing;
        b.addBytes('sub_alex', 300 * K);
        clock += 1000;
        assert.equal(await b.overBytes('sub_alex'), false, 'B: 600 + 300 KiB is under 1 MiB');
        assert.equal(await a.overBytes('sub_alex'), false, 'A: 600 + 300 KiB is under 1 MiB');
        assert.equal(bytesOf('2026-12-22', 'sub_alex'), 900 * K, 'Valkey holds exactly what both moved');
        b.addBytes('sub_alex', 124 * K);
        assert.equal(await b.overBytes('sub_alex'), true, 'B closes at exactly the allowance');
        await b.sync();
        clock += 1000;
        assert.equal(await a.overBytes('sub_alex'), true, 'A closes too, within a second');
        assert.equal(bytesOf('2026-12-22', 'sub_alex'), 1024 * K);
        await a.stop(); await b.stop();
    });

    await check('on: a retried write settles once: a lost answer does not add the same bytes twice', async () => {
        clock = Date.parse('2026-12-22T10:00:00Z');
        const { valkey, state, bytesOf } = fakeValkey();
        const a = on(valkey);
        const b = on(valkey);
        a.addBytes('sub_alex', 600 * K);
        state.loseReply = 1;
        await a.sync();
        assert.equal(bytesOf('2026-12-22', 'sub_alex'), 600 * K, 'the write reached Valkey; only its answer was lost');
        clock += 1000;
        await a.sync();
        await a.sync();
        assert.equal(bytesOf('2026-12-22', 'sub_alex'), 600 * K, 'the retries add nothing');
        b.addBytes('sub_alex', 300 * K);
        assert.equal(await b.overBytes('sub_alex'), false, 'B sees 900 KiB, under 1 MiB');
        assert.equal(await a.overBytes('sub_alex'), false);
        await a.stop(); await b.stop();
        assert.equal(bytesOf('2026-12-22', 'sub_alex'), 900 * K);
    });

    await check('on: bytes moved before midnight UTC settle on their own day, once', async () => {
        clock = Date.parse('2026-12-22T23:59:59.500Z');
        const { valkey, bytesOf } = fakeValkey();
        const a = on(valkey);
        const b = on(valkey);
        a.addBytes('sub_alex', 700 * K);
        clock = Date.parse('2026-12-23T00:00:00.500Z');
        a.addBytes('sub_alex', 100 * K);
        await a.sync();
        assert.equal(bytesOf('2026-12-22', 'sub_alex'), 700 * K, 'the last second of the old day is not lost at midnight');
        assert.equal(bytesOf('2026-12-23', 'sub_alex'), 100 * K, 'and is not carried into the new day');
        await a.sync();
        await a.stop();
        assert.equal(bytesOf('2026-12-22', 'sub_alex'), 700 * K, 'settled once');
        assert.equal(bytesOf('2026-12-23', 'sub_alex'), 100 * K);
        assert.equal(await b.overBytes('sub_alex'), false, 'the new day starts from what it moved');
    });

    await check('on: stop waits for a write already on its way and settles every byte once', async () => {
        clock = Date.parse('2026-12-23T08:00:00Z');
        const { valkey, state, fail, bytesOf } = fakeValkey();
        const a = on(valkey);
        state.hold = 'write';
        a.addBytes('sub_alex', 500 * K);
        const first = a.sync();
        await turn();
        a.addBytes('sub_alex', 300 * K);
        state.hold = null;
        const stopping = a.stop();
        await turn();
        fail();
        await first;
        await stopping;
        assert.equal(bytesOf('2026-12-23', 'sub_alex'), 800 * K, 'the failed write is settled by the last one, not lost');
    });

    await check('on: a Valkey error neither blocks a share nor opens its limits (this process counts instead)', async () => {
        clock = Date.parse('2026-12-22T10:00:05Z');
        const { valkey, state, bytesOf } = fakeValkey();
        const a = on(valkey);
        state.down = true;
        for (let i = 0; i < 3; i++) assert.equal(await a.overRate(share), false);
        assert.equal(await a.overRate(share), true);
        assert.equal(a.status().counting, 'process', 'status says the limits count here');
        a.addBytes('sub_alex', 2 * 1024 * K);
        await a.sync();
        clock += 1000;
        assert.equal(await a.overBytes('sub_alex'), true, 'bytes not settled still count here');
        state.down = false;
        await a.sync();
        assert.equal(bytesOf('2026-12-22', 'sub_alex'), 2 * 1024 * K, 'held bytes reach Valkey once it is back');
        assert.equal(a.status().counting, 'shared', 'and counting is shared again');
        await a.stop();
    });

    await check('on: every wait on Valkey is bounded: a Valkey that does not answer costs one bound, then counts here', async () => {
        clock = Date.parse('2026-12-22T11:00:00Z');
        const { valkey, state, bytesOf } = fakeValkey();
        const timers = manualTimers();
        const a = on(valkey, timers);
        state.hang = true;
        let answered = false;
        const asking = a.overRate(share).then((v) => { answered = true; return v; });
        await turn();
        assert.equal(timers.fire(), 1, 'the request waits on one bound');
        await turn();
        assert.equal(answered, true, 'the request is answered once the bound passes');
        assert.equal(await asking, false);
        const calls = state.calls;
        assert.equal(await a.overRate(share), false, 'the next request does not wait');
        assert.equal(state.calls, calls, 'and does not ask Valkey again within the second');
        assert.equal(a.status().counting, 'process');

        a.addBytes('sub_alex', 400 * K);
        clock += 1000;
        let read = false;
        const reading = a.overBytes('sub_alex').then((v) => { read = true; return v; });
        await turn();
        timers.fire();
        await turn();
        assert.equal(read, true, 'a byte check is bounded too');
        assert.equal(await reading, false);

        let stopped = false;
        const stopping = a.stop().then(() => { stopped = true; });
        await turn();
        timers.fire();
        await turn();
        assert.equal(stopped, true, 'stop is bounded by one wait');
        await stopping;
        state.hang = false;
        const b = on(valkey);
        assert.equal(bytesOf('2026-12-22', 'sub_alex'), 0);
        assert.equal(await b.overBytes('sub_alex'), false);
    });

    await check('the app refuses to start with the switch on and no Valkey, and readiness says where limits count', async () => {
        await assert.rejects(boot({ env: { CONNECT_SHARED_LIMITS: '1' } }), /CONNECT_SHARED_LIMITS needs VALKEY_URL/);
        const t = await boot();
        const ready = (await t.get('/api/ready')).json();
        assert.equal(ready.checks.share_limits.required, false);
        assert.match(JSON.stringify(ready.checks.share_limits), /this process only/);
        assert.equal(t.ctx.proxy.limits.scope, 'process');
    });

    await check('readiness reports shared only while Valkey answers, and the fallback to this process when it fails', async () => {
        const { valkey, state } = fakeValkey();
        const t = await boot({ env: { CONNECT_SHARED_LIMITS: '1' }, valkey });
        let ready = (await t.get('/api/ready')).json();
        assert.equal(ready.checks.share_limits.status, 'ok');
        assert.equal(ready.checks.share_limits.detail.counting, 'shared');

        state.down = true;
        assert.equal(await t.ctx.proxy.limits.overRate(share), false, 'the request goes on, counted here');
        state.down = false;
        ready = (await t.get('/api/ready')).json();
        assert.equal(ready.checks.share_limits.status, 'fail', 'not "ok, shared" while it counts here');
        assert.match(ready.checks.share_limits.error, /this process only/);
        assert.equal(ready.checks.share_limits.detail.counting, 'process');
        assert.ok(ready.degraded.includes('share_limits'));
        assert.doesNotMatch(JSON.stringify(ready.checks.share_limits), /connection refused/, 'no Valkey error text on a public page');
    });

    await check('readiness reports the fallback when Valkey stops answering before any request fails', async () => {
        const { valkey, state } = fakeValkey();
        const t = await boot({ env: { CONNECT_SHARED_LIMITS: '1' }, valkey });
        state.down = true;
        const ready = (await t.get('/api/ready')).json();
        assert.equal(ready.checks.share_limits.status, 'fail');
        assert.match(ready.checks.share_limits.error, /this process only/);
    });

    done();
})();
