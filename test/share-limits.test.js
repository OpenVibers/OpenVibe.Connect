'use strict';
// Share limits across replicas (plan new 10): a share's requests per minute and an owner's bytes per day are counted
// together by every process when CONNECT_SHARED_LIMITS is on, and in one process only when it is off (the default).
const assert = require('node:assert/strict');
const configLib = require('../server/config');
const { createShareLimits } = require('../server/edge/share-limits');
const { boot } = require('./helpers/boot');
const { check, done } = require('./helpers/check');

/** One in-memory Valkey that several "replicas" share: the commands the share limits use, nothing more. */
function fakeValkey({ prefix = 'ov:connect:' } = {}) {
    const data = new Map();
    const state = { down: false, calls: 0 };
    const guard = () => { state.calls++; if (state.down) throw new Error('connection refused'); };
    const num = (k) => Number(data.get(k) || 0);
    const client = {
        defineCommand(name) {
            // openvibe-sdk/limits' check-every-window-then-count script.
            client[name] = async (n, ...rest) => {
                guard();
                const keys = rest.slice(0, n); const argv = rest.slice(n);
                let worst = 0; let wr = -1;
                keys.forEach((k, i) => { if (num(k) >= Number(argv[i * 3])) { const r = Number(argv[i * 3 + 2]); if (r > wr) { worst = i + 1; wr = r; } } });
                if (worst) return [worst, wr];
                for (const k of keys) data.set(k, num(k) + 1);
                return [0];
            };
        },
        async get(k) { guard(); return data.has(k) ? String(data.get(k)) : null; },
        async incrby(k, n) { guard(); data.set(k, num(k) + Number(n)); return num(k); },
        async expire() { guard(); return 1; },
    };
    return { valkey: { client, prefix, key: (...parts) => prefix + parts.join(':') }, state, data };
}

const config = (env = {}) => configLib.load({ NODE_ENV: 'test', CONNECT_REQUESTS_PER_MINUTE: '3', CONNECT_BYTES_PER_DAY: String(1024 * 1024), ...env });
const share = { id: 'shr_one', owner_subject: 'sub_alex' };
const quiet = { warn() {} };

(async () => {
    let clock = Date.parse('2026-12-21T10:00:05Z');
    const now = () => clock;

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
        assert.equal(state.calls, 0, 'nothing reaches Valkey while the switch is off');
    });

    await check('on: two replicas share one minute of requests for a share', async () => {
        const { valkey } = fakeValkey();
        const a = createShareLimits({ config: config({ CONNECT_SHARED_LIMITS: '1' }), valkey, now, log: quiet });
        const b = createShareLimits({ config: config({ CONNECT_SHARED_LIMITS: '1' }), valkey, now, log: quiet });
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
        const a = createShareLimits({ config: config({ CONNECT_SHARED_LIMITS: '1' }), valkey, now, log: quiet });
        const b = createShareLimits({ config: config({ CONNECT_SHARED_LIMITS: '1' }), valkey, now, log: quiet });
        a.addBytes('sub_alex', 600 * 1024);
        await a.sync();
        assert.equal(await b.overBytes('sub_alex'), false);
        b.addBytes('sub_alex', 500 * 1024);
        assert.equal(await b.overBytes('sub_alex'), true, 'what B moved plus what A pushed is over the day');
        await b.sync();
        clock += 1000;
        assert.equal(await a.overBytes('sub_alex'), true, 'A reads the shared total within a second');
        assert.equal(await a.overBytes('sub_kim'), false, 'another owner is not affected');
        clock = Date.parse('2026-12-22T00:00:01Z');
        assert.equal(await a.overBytes('sub_alex'), false, 'a new UTC day opens again');
        await a.stop(); await b.stop();
    });

    await check('on: a Valkey error neither blocks a share nor opens its limits (this process counts instead)', async () => {
        const { valkey, state, data } = fakeValkey();
        const a = createShareLimits({ config: config({ CONNECT_SHARED_LIMITS: '1' }), valkey, now, log: quiet });
        state.down = true;
        for (let i = 0; i < 3; i++) assert.equal(await a.overRate(share), false);
        assert.equal(await a.overRate(share), true);
        a.addBytes('sub_alex', 2 * 1024 * 1024);
        await a.sync();
        clock += 1000;
        assert.equal(await a.overBytes('sub_alex'), true, 'bytes not pushed still count here');
        state.down = false;
        await a.sync();
        assert.equal(data.get('ov:connect:bytes:2026-12-22:sub_alex'), 2 * 1024 * 1024, 'held bytes reach Valkey once it is back');
        await a.stop();
    });

    await check('the app refuses to start with the switch on and no Valkey, and readiness says where limits count', async () => {
        await assert.rejects(boot({ env: { CONNECT_SHARED_LIMITS: '1' } }), /CONNECT_SHARED_LIMITS needs VALKEY_URL/);
        const t = await boot();
        const ready = (await t.get('/api/ready')).json();
        assert.equal(ready.checks.share_limits.required, false);
        assert.match(JSON.stringify(ready.checks.share_limits), /this process only/);
        assert.equal(t.ctx.proxy.limits.scope, 'process');
    });

    done();
})();
