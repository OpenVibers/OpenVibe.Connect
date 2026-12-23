'use strict';
// Share limits across replicas (plan new 10): a share's requests per minute and an owner's bytes per day are counted
// together by every process when CONNECT_SHARED_LIMITS is on, and in one process only when it is off (the default).
const assert = require('node:assert/strict');
const configLib = require('../server/config');
const { createShareLimits } = require('../server/edge/share-limits');
const { createServiceReadiness } = require('../server/observability');
const { runScript } = require('./helpers/lua');
const { boot } = require('./helpers/boot');
const { check, done } = require('./helpers/check');

// Every error the production script raised: the code under test counts one as a Valkey failure, so it is checked
// on its own at the end.
const scriptErrors = [];

/**
 * One in-memory Valkey that several "replicas" share: the commands the share limits use, nothing more.
 *   state.down       every call fails at once
 *   state.broken     the calls of these counters fail at once ('requests', 'bytes'); the other counter answers
 *   state.hang       every call waits for an answer that never comes
 *   state.hold       'answer': a write is applied now and its answer waits; 'write': the write itself waits
 *                    (release() applies and answers the held ones, fail() drops them with an error; a held
 *                    entry's apply() runs the same command again, as a client resending it after a reconnect)
 *   state.loseReply  the next n writes are applied, then their answer is lost (an error)
 *   state.pingHold   ready() waits until pong() answers it
 */
function fakeValkey({ prefix = 'ov:connect:' } = {}) {
    const data = new Map();
    const ttl = new Map();
    const state = { down: false, broken: new Set(), hang: false, hold: null, loseReply: 0, calls: 0, held: [], pingHold: false, pings: [], scripts: {} };
    function run(kind, apply) {
        state.calls++;
        if (state.down || state.broken.has(kind)) return Promise.reject(new Error('connection refused'));
        if (state.hang) return new Promise(() => {});
        if (state.hold === 'write') return new Promise((resolve, reject) => state.held.push({ ok: () => resolve(apply()), fail: reject, apply }));
        const out = apply();
        if (state.loseReply > 0) { state.loseReply--; return Promise.reject(new Error('connection reset')); }
        if (state.hold === 'answer') return new Promise((resolve, reject) => state.held.push({ ok: () => resolve(out), fail: reject }));
        return Promise.resolve(out);
    }
    const client = {
        // The script server/edge/share-limits.js defines, run as Valkey runs it (test/helpers/lua.js): the fake holds
        // no counting logic of its own, so a change to the production Lua changes what these tests see.
        defineCommand(name, { lua }) {
            assert.equal(typeof lua, 'string', 'a script is defined with its Lua');
            state.scripts[name] = lua;
            client[name] = (numKeys, ...args) => {
                const keys = args.slice(0, numKeys); const argv = args.slice(numKeys);
                return run(keys[0].includes(':share-bytes:') ? 'bytes' : 'requests', () => {
                    try { return runScript(lua, keys, argv, data, ttl); } catch (err) { scriptErrors.push(err); throw err; }
                });
            };
        },
    };
    const release = () => { for (const h of state.held.splice(0)) h.ok(); };
    const fail = () => { for (const h of state.held.splice(0)) h.fail(new Error('connection reset')); };
    const pong = (ok = true) => { for (const p of state.pings.splice(0)) p(ok ? { ok: true, detail: { store: 'valkey' } } : { ok: false, error: 'valkey: connection refused' }); };
    const sumOf = (suffix) => {
        let total = 0;
        for (const [k, v] of data) if (k.endsWith(suffix) && v instanceof Map) total += [...v.values()].reduce((x, y) => x + Number(y), 0);
        return total;
    };
    /** Every byte Valkey holds for an owner's day. */
    const bytesOf = (day, owner) => sumOf(`bytes:${day}:${owner}`);
    /** Every request Valkey holds for a share's minute (an ISO time inside it). */
    const requestsOf = (at, shareId) => sumOf(`requests:${Math.floor(Date.parse(at) / 60_000) * 60}:${shareId}`);
    const valkey = {
        client, prefix, key: (...parts) => prefix + parts.join(':'),
        async ready() {
            if (state.pingHold) return new Promise((resolve) => state.pings.push(resolve));
            return state.down || state.hang ? { ok: false, error: 'valkey: connection refused' } : { ok: true, detail: { store: 'valkey' } };
        },
    };
    return { valkey, state, data, ttl, release, fail, pong, bytesOf, requestsOf };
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

    await check('on: each counter says where it counts now: one counter answering never clears the other\'s failure', async () => {
        clock = Date.parse('2026-12-22T12:00:05Z');
        const { valkey, state } = fakeValkey();
        const a = on(valkey);

        // The byte counter fails, then a request answers.
        state.broken.add('bytes');
        a.addBytes('sub_alex', 100 * K);
        await a.sync();
        clock += 1000;
        assert.equal(await a.overRate(share), false);
        let st = a.status();
        assert.equal(st.counting, 'process', 'a healthy request does not make the failed byte counter "shared"');
        assert.equal(st.counters.bytes.counting, 'process', 'bytes count here');
        assert.equal(st.counters.requests.counting, 'shared', 'requests count on Valkey');

        // The request counter fails too, then (bytes back) a byte check answers: the request counter stays failed.
        state.broken = new Set(['requests']);
        clock += 1000;
        assert.equal(await a.overRate(share), false, 'counted here');
        clock += 1000;
        assert.equal(await a.overBytes('sub_alex'), false);
        st = a.status();
        assert.equal(st.counting, 'process', 'a healthy byte check does not make the failed request counter "shared"');
        assert.equal(st.counters.bytes.counting, 'shared', 'the byte counter answered and Valkey has its bytes');
        assert.equal(st.counters.requests.counting, 'process');
        await a.stop();

        // Other order: a request fails first, then bytes answer.
        const v = fakeValkey();
        const c = on(v.valkey);
        v.state.broken.add('requests');
        assert.equal(await c.overRate(share), false);
        c.addBytes('sub_alex', 100 * K);
        assert.equal(await c.overBytes('sub_alex'), false);
        assert.equal(c.status().counting, 'process', 'not "shared" while requests count here');
        assert.equal(c.status().counters.requests.counting, 'process');
        assert.equal(c.status().counters.bytes.counting, 'shared');
        await c.stop();
        assert.equal(on(fakeValkey().valkey).status().counting, 'unverified', 'nothing has answered yet: not "shared"');
    });

    await check('on: a counter recovers by its own answers once Valkey holds what it counted here, with or without traffic', async () => {
        clock = Date.parse('2026-12-22T13:00:05Z');
        const { valkey, state, requestsOf, bytesOf } = fakeValkey();
        const a = on(valkey);
        state.broken = new Set(['requests', 'bytes']);
        assert.equal(await a.overRate(share), false);
        assert.equal(await a.overRate(share), false);
        a.addBytes('sub_alex', 200 * K);
        await a.sync();
        assert.equal(a.status().counting, 'process');

        // Valkey answers bytes again; the request counter still holds two requests Valkey does not have.
        state.broken = new Set(['requests']);
        await a.sync();
        assert.equal(bytesOf('2026-12-22', 'sub_alex'), 200 * K);
        assert.equal(a.status().counting, 'process', 'the byte counter answering does not recover the request counter');
        assert.equal(a.status().counters.bytes.counting, 'shared');
        assert.equal(a.status().counters.requests.counting, 'process');

        // Requests answer again: the next sync folds the two requests counted here into Valkey, then it is shared.
        state.broken = new Set();
        await a.sync();
        assert.equal(requestsOf('2026-12-22T13:00:05Z', share.id), 2, 'Valkey has the requests counted here, once');
        await a.sync();
        assert.equal(requestsOf('2026-12-22T13:00:05Z', share.id), 2);
        assert.equal(a.status().counters.requests.counting, 'shared');
        assert.equal(a.status().counting, 'shared');
        assert.equal(a.status().since, null);

        // Without traffic: a request counter that failed in a minute now over recovers by sync's own question.
        state.broken = new Set(['requests']);
        assert.equal(await a.overRate(share), false);
        clock += 60_000;
        await a.sync();
        assert.equal(a.status().counters.requests.counting, 'process', 'still failing');
        state.broken = new Set();
        await a.sync();
        assert.equal(a.status().counters.requests.counting, 'shared', 'Valkey answers and nothing is held here');
        await a.stop();
    });

    await check('on: requests on either side of a failure or a recovery count in one minute, each once', async () => {
        clock = Date.parse('2026-12-22T14:00:05Z');
        // One replica: one request on Valkey, one counted here, Valkey back: one more, then the minute is full.
        let v = fakeValkey();
        const a = on(v.valkey);
        assert.equal(await a.overRate(share), false, '1, on Valkey');
        v.state.down = true;
        assert.equal(await a.overRate(share), false, '2, here');
        v.state.down = false;
        clock += 1000;
        assert.equal(await a.overRate(share), false, '3, on Valkey');
        assert.equal(v.requestsOf('2026-12-22T14:00:05Z', share.id), 3, 'the one counted here reached Valkey once');
        assert.equal(await a.overRate(share), true, 'the fourth is over: the minute did not start again at either change');
        assert.equal(v.requestsOf('2026-12-22T14:00:05Z', share.id), 4, 'a refused request counts too, as in one process');
        await a.stop();

        // Two replicas, failure: two requests on Valkey, then B counts here from what Valkey last told it.
        clock = Date.parse('2026-12-22T14:01:05Z');
        v = fakeValkey();
        const b = on(v.valkey);
        const c = on(v.valkey);
        assert.equal(await b.overRate(share), false);
        assert.equal(await c.overRate(share), false);
        v.state.down = true;
        assert.equal(await c.overRate(share), false, 'the third, counted here');
        assert.equal(await c.overRate(share), true, 'the fourth is over, though Valkey is down');
        await b.stop(); await c.stop();

        // Two replicas, recovery: what B counted here during the failure reaches Valkey with its next answer.
        clock = Date.parse('2026-12-22T14:02:05Z');
        v = fakeValkey();
        const d = on(v.valkey);
        const e = on(v.valkey);
        v.state.down = true;
        assert.equal(await d.overRate(share), false);
        assert.equal(await d.overRate(share), false);
        v.state.down = false;
        clock += 1000;
        assert.equal(await e.overRate(share), false, 'the third, on Valkey');
        assert.equal(await d.overRate(share), true, 'D\'s two plus E\'s one fill the minute');
        assert.equal(await e.overRate(share), true);
        assert.equal(v.requestsOf('2026-12-22T14:02:05Z', share.id), 5, 'five requests through the share, each counted once');
        await d.stop(); await e.stop();
    });

    await check('admission-settlement: one accepted request whose count arrives late or twice during a recovery settles once, in both orders', async () => {
        for (const order of ['late after the recovery write', 'late before the recovery write']) {
            clock = Date.parse('2026-12-22T15:00:05Z');
            const { valkey, state, requestsOf } = fakeValkey();
            const timers = manualTimers();
            const a = on(valkey, timers);
            state.hold = 'write';
            const asking = a.overRate(share);
            await turn();
            assert.equal(timers.fire(), 1, `${order}: the admission waits on one bound`);
            assert.equal(await asking, false, `${order}: the request goes on, counted here`);
            let st = a.status().counters.requests;
            assert.equal(st.counting, 'process', `${order}: whether Valkey counted it is not known`);
            assert.equal(st.unsettled, 1, `${order}: the one request Valkey has not confirmed is explicit`);
            state.hold = null;
            const late = state.held.splice(0);
            assert.equal(late.length, 1);
            const deliver = () => { for (const h of late) { h.ok(); h.apply(); } };   // delivered, then resent
            clock += 1000;
            if (order === 'late before the recovery write') deliver();
            await a.sync();
            if (order === 'late after the recovery write') deliver();
            await turn();
            assert.equal(requestsOf('2026-12-22T15:00:05Z', share.id), 1, `${order}: one accepted request is one count on Valkey`);
            st = a.status().counters.requests;
            assert.equal(st.counting, 'shared', `${order}: settled`);
            assert.equal(st.unsettled, 0);
            assert.equal(await a.overRate(share), false, `${order}: 2`);
            assert.equal(await a.overRate(share), false, `${order}: 3`);
            assert.equal(await a.overRate(share), true, `${order}: the fourth is over, not the fifth`);
            await a.stop();
        }
    });

    await check('replayed-decision: the last admitted request, its reply lost and the call resent, is still admitted', async () => {
        // A limit of one: the visitor's only request is admitted, the reply is lost on a reconnect, the client resends
        // the same call and that answer is the first one Connect receives, before the bound.
        clock = Date.parse('2026-12-22T15:10:05Z');
        const one = config({ CONNECT_SHARED_LIMITS: '1', CONNECT_REQUESTS_PER_MINUTE: '1' });
        const { valkey, state, requestsOf } = fakeValkey();
        const timers = manualTimers();
        const a = on(valkey, { ...timers, config: one });
        state.hold = 'write';
        const asking = a.overRate(share);
        await turn();
        const [call] = state.held.splice(0);
        state.hold = null;
        call.apply();   // the call lands; its reply is lost
        call.ok();      // the resent call lands and answers
        assert.equal(await asking, false, 'the visitor\'s only request is admitted, not refused by its own replay');
        assert.equal(timers.fire(), 0, 'answered within the bound');
        assert.equal(requestsOf('2026-12-22T15:10:05Z', share.id), 1, 'counted once');
        assert.equal(a.status().counters.requests.counting, 'shared');
        assert.equal(await a.overRate(share), true, 'the next request is over the minute');
        await a.stop();

        // The default limit of three: the third (the last admitted) replayed is admitted, the fourth is not.
        clock = Date.parse('2026-12-22T15:11:05Z');
        const v = fakeValkey();
        const b = on(v.valkey, manualTimers());
        assert.equal(await b.overRate(share), false);
        assert.equal(await b.overRate(share), false);
        v.state.hold = 'write';
        const third = b.overRate(share);
        await turn();
        const [again] = v.state.held.splice(0);
        v.state.hold = null;
        again.apply(); again.apply(); again.ok();   // landed, resent, resent again
        assert.equal(await third, false, 'the third request keeps its answer');
        assert.equal(v.requestsOf('2026-12-22T15:11:05Z', share.id), 3);
        assert.equal(await b.overRate(share), true, 'the fourth is over');
        await b.stop();
    });

    await check('replayed-decision: an admitted request keeps its answer when another replica counted before the resend lands', async () => {
        clock = Date.parse('2026-12-22T15:12:05Z');
        const one = config({ CONNECT_SHARED_LIMITS: '1', CONNECT_REQUESTS_PER_MINUTE: '1' });
        const { valkey, state, requestsOf } = fakeValkey();
        const a = on(valkey, { ...manualTimers(), config: one });
        const b = on(valkey, { ...manualTimers(), config: one });
        state.hold = 'write';
        const asking = a.overRate(share);
        await turn();
        const [call] = state.held.splice(0);
        state.hold = null;
        call.apply();                                   // A's request lands and is admitted; its reply is lost
        assert.equal(await b.overRate(share), true, 'the minute is full for B');
        call.ok();                                      // A's resent call lands after B's
        assert.equal(await asking, false, 'A\'s request is answered as it was decided: admitted');
        assert.equal(requestsOf('2026-12-22T15:12:05Z', share.id), 2, 'A\'s request once and B\'s refused one');

        // A refusal stays one when it is resent.
        state.hold = 'write';
        const refused = b.overRate(share);
        await turn();
        const [no] = state.held.splice(0);
        state.hold = null;
        no.apply(); no.ok();
        assert.equal(await refused, true, 'a refused request resent is still refused');
        await a.stop(); await b.stop();
    });

    await check('replayed-decision: the admitted numbers stay small and expire with their minute', async () => {
        clock = Date.parse('2026-12-22T15:13:05Z');
        const { valkey, data, ttl } = fakeValkey();
        const a = on(valkey);
        for (let i = 0; i < 10; i++) await a.overRate(share);
        const marks = [...data].filter(([k]) => k.includes(':share-admitted:'));
        assert.equal(marks.length, 1, 'one bitmap for this replica\'s minute of this share');
        assert.deepEqual([...marks[0][1].bits].sort((x, y) => x - y), [1, 2, 3], 'only the three admitted numbers are marked');
        assert.equal(ttl.get(marks[0][0]), 120, 'it expires with the minute\'s count');
        await a.stop();
    });

    await check('cold-mixed-readiness: a healthy ping verifies no counter: unverified until both counters have answered', async () => {
        clock = Date.parse('2026-12-22T16:00:05Z');
        const s = { db: { ready: async () => ({ ok: true, detail: 'test' }) } };
        const readinessOf = (valkey, limits) => createServiceReadiness({ s, config: config({ CONNECT_SHARED_LIMITS: '1' }), valkey, limits });
        const shareLimits = async (r) => (await r.run()).checks.share_limits;

        // Cold: the ping answers, neither counter has.
        let v = fakeValkey();
        let a = on(v.valkey, { syncMs: 3_600_000 });
        let r = readinessOf(v.valkey, a);
        let c = await shareLimits(r);
        assert.equal(c.status, 'fail', 'not "ok" on a ping alone');
        assert.equal(c.detail.counting, 'unverified');
        assert.equal(c.detail.counters.requests.counting, 'unverified');
        assert.equal(c.detail.counters.bytes.counting, 'unverified');

        // Mixed: requests answered, bytes not yet.
        assert.equal(await a.overRate(share), false);
        c = await shareLimits(r);
        assert.equal(c.status, 'fail', 'one counter answering does not verify the other');
        assert.equal(c.detail.counting, 'unverified');
        assert.equal(c.detail.counters.requests.counting, 'shared');
        assert.equal(c.detail.counters.bytes.counting, 'unverified');
        assert.match(c.error, /bytes/);

        // Without traffic, sync asks the counter that has not answered; then both are verified.
        await a.sync();
        c = await shareLimits(r);
        assert.equal(c.status, 'ok');
        assert.equal(c.detail.counting, 'shared');
        assert.equal(v.requestsOf('2026-12-22T16:00:05Z', share.id), 1, 'asking writes no count');
        await a.stop();

        // Other order: bytes answered, requests not yet.
        v = fakeValkey();
        a = on(v.valkey, { syncMs: 3_600_000 });
        r = readinessOf(v.valkey, a);
        assert.equal(await a.overBytes('sub_alex'), false);
        c = await shareLimits(r);
        assert.equal(c.status, 'fail');
        assert.equal(c.detail.counting, 'unverified');
        assert.equal(c.detail.counters.requests.counting, 'unverified');
        assert.equal(c.detail.counters.bytes.counting, 'shared');
        assert.match(c.error, /requests/);
        await a.sync();
        c = await shareLimits(r);
        assert.equal(c.status, 'ok');
        assert.equal(c.detail.counting, 'shared');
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

    await check('readiness reports shared only while Valkey answers, and the fallback to this process when it fails', async () => {
        const { valkey, state } = fakeValkey();
        const t = await boot({ env: { CONNECT_SHARED_LIMITS: '1' }, valkey });
        let ready = (await t.get('/api/ready')).json();
        // Cold, sync may or may not have asked both counters yet: 'ok' exactly when both have answered.
        assert.equal(ready.checks.share_limits.status === 'ok', ready.checks.share_limits.detail.counting === 'shared', 'not "ok" while unverified');
        assert.notEqual(ready.checks.share_limits.detail.counting, 'process');

        assert.equal(await t.ctx.proxy.limits.overRate(share), false);
        assert.equal(await t.ctx.proxy.limits.overBytes('sub_alex'), false);
        ready = (await t.get('/api/ready')).json();
        assert.equal(ready.checks.share_limits.status, 'ok');
        assert.equal(ready.checks.share_limits.detail.counting, 'shared');
        assert.equal(ready.checks.share_limits.detail.counters.requests.counting, 'shared');
        assert.equal(ready.checks.share_limits.detail.counters.bytes.counting, 'shared');

        // Requests fail (the ping still answers): the app's own sync cannot settle them while the test reads.
        state.broken.add('requests');
        assert.equal(await t.ctx.proxy.limits.overRate(share), false, 'the request goes on, counted here');
        ready = (await t.get('/api/ready')).json();
        assert.equal(ready.checks.share_limits.status, 'fail', 'not "ok, shared" while it counts here');
        assert.match(ready.checks.share_limits.error, /requests.*this process only/);
        assert.equal(ready.checks.share_limits.detail.counting, 'process');
        assert.equal(ready.checks.share_limits.detail.counters.requests.counting, 'process');
        assert.equal(ready.checks.share_limits.detail.counters.bytes.counting, 'shared');
        assert.ok(ready.degraded.includes('share_limits'));
        assert.doesNotMatch(JSON.stringify(ready.checks.share_limits), /connection refused/, 'no Valkey error text on a public page');

        state.broken.clear();
        await t.ctx.proxy.limits.sync();
        ready = (await t.get('/api/ready')).json();
        assert.equal(ready.checks.share_limits.status, 'ok', 'shared again once Valkey holds what was counted here');
        assert.equal(ready.checks.share_limits.detail.counting, 'shared');
    });

    await check('readiness says the next count is unverified when Valkey stops answering before any counter fails', async () => {
        const { valkey, state } = fakeValkey();
        const t = await boot({ env: { CONNECT_SHARED_LIMITS: '1' }, valkey });
        assert.equal(await t.ctx.proxy.limits.overRate(share), false);
        state.down = true;
        const ready = (await t.get('/api/ready')).json();
        assert.equal(ready.checks.share_limits.status, 'fail');
        assert.match(ready.checks.share_limits.error, /this process only once a call fails/);
        assert.equal(ready.checks.share_limits.detail.counting, 'unverified', 'neither "shared" nor a guessed "process"');
        assert.equal(ready.checks.share_limits.detail.valkey, 'no answer');
    });

    await check('readiness reports a counter that fails while its Valkey ping is on its way', async () => {
        const { valkey, state, pong } = fakeValkey();
        const t = await boot({ env: { CONNECT_SHARED_LIMITS: '1' }, valkey });
        assert.equal(await t.ctx.proxy.limits.overRate(share), false);
        assert.equal(await t.ctx.proxy.limits.overBytes('sub_alex'), false);
        state.pingHold = true;
        const asking = t.get('/api/ready');
        for (let i = 0; i < 200 && state.pings.length < 2; i++) await new Promise((r) => setImmediate(r));
        assert.ok(state.pings.length >= 1, 'the ping is on its way');
        state.broken.add('bytes');
        t.ctx.proxy.limits.addBytes('sub_alex', K);
        await t.ctx.proxy.limits.sync();
        pong(true);
        const ready = (await asking).json();
        assert.equal(ready.checks.share_limits.status, 'fail', 'the ping answered, but bytes count here now');
        assert.equal(ready.checks.share_limits.detail.counting, 'process');
        assert.equal(ready.checks.share_limits.detail.counters.bytes.counting, 'process');
    });

    await check('off: stop says nothing about Valkey, which this process never uses', async () => {
        const warned = [];
        const a = createShareLimits({ config: config(), now, log: { warn: (m) => warned.push(m) } });
        a.addBytes('sub_alex', 500 * K);
        assert.equal(await a.overRate(share), false);
        await a.stop();
        assert.deepEqual(warned, [], 'no "bytes not settled on Valkey" warning at every restart of a single process');
    });

    await check('on: what other replicas moved today stays counted when Valkey loses the day\'s key (evicted, restarted empty)', async () => {
        clock = Date.parse('2026-12-23T10:00:05Z');
        const { valkey, data } = fakeValkey();
        const a = on(valkey); const b = on(valkey);
        b.addBytes('sub_alex', 900 * K);
        await b.sync();
        a.addBytes('sub_alex', 100 * K);
        assert.equal(await a.overBytes('sub_alex'), false, '1000 KiB of 1024');
        data.clear();
        a.addBytes('sub_alex', 100 * K);
        clock += 1000;
        assert.equal(await a.overBytes('sub_alex'), true, 'B\'s 900 KiB still count: 1100 KiB is over the day');
        await a.stop(); await b.stop();
    });

    await check('the edge opens no stream for a visitor who left while the share limits were asked (HTTP and WebSocket)', async () => {
        const { EventEmitter } = require('node:events');
        const { createProxy } = require('../server/edge/proxy');
        const cfg = config({ CONNECT_SHARED_LIMITS: '1' });
        const sh = { id: 'shr_gone', owner_subject: 'sub_alex', host: 'agents--alex-dev.openvibe.link', status: 'active', policy_version: 1, local_port: 8080 };
        const opened = [];
        const tunnel = { busy: false, congested: false, streams: new Map(), clientInfo: null, open(h) { opened.push(h); this.streams.set(opened.length, h); return opened.length; }, send() {}, data() {}, end() {}, abort(id) { this.streams.delete(id); }, release(id) { this.streams.delete(id); } };
        const asked = [];
        // The limits answer only when the test says so, as Valkey does after its round trip.
        const limits = { overRate: () => new Promise((resolve) => asked.push(resolve)), overBytes: async () => false, addBytes() {}, stop: async () => {}, scope: 'shared' };
        const proxy = createProxy({
            config: cfg, log: quiet, limits, tunnels: { get: () => tunnel },
            shares: { byHost: async () => sh },
            gate: { splitCookies: () => ({ ours: 'cookie', rest: '' }), verify: () => ({ subject: 'sub_bob', username: 'bob' }) },
        });
        const waitAsked = async () => { for (let i = 0; i < 50 && !asked.length; i++) await turn(1); assert.equal(asked.length, 1, 'the limits were asked'); };
        const rawSocket = () => Object.assign(new EventEmitter(), { destroyed: false, readableEnded: false, remoteAddress: '127.0.0.1', write() { return true; }, end() { this.destroyed = true; }, destroy() { this.destroyed = true; }, pause() {}, resume() {} });

        for (const leave of ['close', 'end']) {
            // A WebSocket upgrade: the visitor closes (or sends its end) during the wait.
            const socket = rawSocket();
            const req = { method: 'GET', url: '/ws', headers: { host: sh.host, cookie: 'ovc=x', upgrade: 'websocket', connection: 'Upgrade' }, rawHeaders: ['Host', sh.host], socket };
            const going = proxy.upgrade(req, socket, Buffer.alloc(0));
            await waitAsked();
            if (leave === 'close') { socket.destroyed = true; socket.emit('close'); } else { socket.readableEnded = true; socket.emit('end'); }
            asked.shift()(false);
            await going;
            assert.equal(opened.length, 0, `no stream to the app for an upgrade whose visitor left (${leave})`);
            assert.equal(tunnel.streams.size, 0);
        }

        // An HTTP request: the connection closes during the wait.
        const socket = rawSocket();
        const req = Object.assign(new EventEmitter(), { method: 'GET', url: '/sse', headers: { host: sh.host, cookie: 'ovc=x', accept: 'text/event-stream' }, rawHeaders: ['Host', sh.host], socket });
        const res = Object.assign(new EventEmitter(), { destroyed: false, headersSent: false, writableFinished: false, writeHead() { this.headersSent = true; }, write() { return true; }, end() {}, setHeader() {}, getHeader() {} });
        const going = proxy.handle(req, res);
        await waitAsked();
        socket.destroyed = true; res.destroyed = true; res.emit('close');
        asked.shift()(false);
        await going;
        assert.equal(opened.length, 0, 'no stream to the app for a request whose visitor left');

        // The same visitor, still there: the stream opens (the check above is not one that refuses everyone).
        const here = rawSocket();
        const live = proxy.upgrade({ method: 'GET', url: '/ws', headers: { host: sh.host, cookie: 'ovc=x' }, rawHeaders: ['Host', sh.host], socket: here }, here, Buffer.alloc(0));
        await waitAsked();
        asked.shift()(false);
        await live;
        assert.equal(opened.length, 1, 'a visitor still connected gets its stream');
        await proxy.stop();
    });

    await check('the production script ran without an error in every check', async () => {
        assert.deepEqual(scriptErrors.map((e) => e.message), []);
    });

    done();
})();
