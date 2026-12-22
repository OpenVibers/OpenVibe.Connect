'use strict';

/**
 * A share's requests per minute (config.shares.perMinute) and the bytes an owner's shares may move in a UTC day
 * (config.shares.bytesPerDay), counted where every serving process sees the same numbers.
 *
 *   overRate(share)    → Promise<boolean>   one request through the share; true when over its minute
 *   addBytes(owner, n)                      bytes moved for that owner (either direction)
 *   overBytes(owner)   → Promise<boolean>   true when the owner has used today's allowance
 *   sync()             settle this process's bytes now        stop()   the last settle
 *   status()           { scope, counting: 'shared' | 'process', failures, since }   for readiness
 *   scope              'process' | 'shared'
 *
 * Process scope (the default: CONNECT_SHARED_LIMITS unset). Counted in this process's memory, which is right only
 * for a single-process deployment: a second replica would give every share and owner a second allowance.
 *
 * Shared scope (CONNECT_SHARED_LIMITS=1, needs VALKEY_URL). Every replica counts together on Valkey:
 *   - requests use openvibe-sdk/limits' Valkey store (one atomic check-and-count per request, fixed minutes);
 *   - bytes: each process keeps its own running total per owner and UTC day and writes it, about once a second, into
 *     its own field of the owner's day hash (a script keeps the larger value, so a retry, a late reply or a second
 *     write never adds the same bytes twice), then reads what the other replicas wrote. An owner over the allowance
 *     is refused on every replica within about a second. Bytes moved before midnight are settled on their own day,
 *     and stop() waits for a write already on its way before the last one.
 * Every wait on Valkey is bounded (waitMs). A Valkey error or a slow answer never blocks a share and never opens a
 * limit: that request is counted in this process, and an owner's bytes stay counted here until Valkey has them.
 * status() says when the limits are counted in this process because Valkey failed.
 */
const crypto = require('node:crypto');
const { createValkeyLimitStore } = require('openvibe-sdk/limits');

const DAY_TTL_S = 2 * 86400;
// KEYS[1] the owner's day hash; ARGV: this replica's field, its running total, the TTL. Keeps the larger total and
// returns { every replica's sum, this replica's stored total } as strings.
const BYTES_SCRIPT = `
local cur = tonumber(redis.call('HGET', KEYS[1], ARGV[1]) or '0')
local v = tonumber(ARGV[2])
if v > cur then redis.call('HSET', KEYS[1], ARGV[1], ARGV[2]); cur = v end
if cur > 0 then redis.call('EXPIRE', KEYS[1], tonumber(ARGV[3])) end
local sum = 0
for _, x in ipairs(redis.call('HVALS', KEYS[1])) do sum = sum + tonumber(x) end
return { tostring(sum), tostring(cur) }
`;

function createShareLimits({
    config, valkey = null, log = console, now = () => Date.now(), syncMs = 1000, waitMs = 250,
    setTimer = setTimeout, clearTimer = clearTimeout, replica = crypto.randomUUID(),
}) {
    const shared = Boolean(config.shares.sharedLimits && valkey);
    const perMinute = config.shares.perMinute;
    const perDay = config.shares.bytesPerDay;
    const store = shared ? createValkeyLimitStore(valkey) : null;
    const client = shared ? valkey.client : null;
    if (client && typeof client.ovShareBytes !== 'function') client.defineCommand('ovShareBytes', { lua: BYTES_SCRIPT });
    const today = () => new Date(now()).toISOString().slice(0, 10);

    // Since when (and how often) Valkey failed; null since a later call worked again. During a failure a request
    // asks Valkey again at most once per syncMs, so the outage does not add waitMs to every request.
    const health = { failures: 0, since: null, retryAt: 0 };
    function failed(what, err) {
        health.failures++;
        if (health.since === null) health.since = now();
        health.retryAt = now() + syncMs;
        if (health.failures === 1 || health.failures % 100 === 0) log.warn(`[OpenVibe.Connect] shared share limits failed (${what}: ${err.message}); counting in this process`);
    }
    function worked() {
        if (health.since !== null && log.info) log.info('[OpenVibe.Connect] shared share limits answer again; counting on Valkey');
        health.since = null;
    }
    /** A Valkey call that answers within waitMs or counts as failed (a late answer is ignored). */
    function bounded(call) {
        let timer;
        const answer = new Promise((resolve) => resolve(call()));
        const late = new Promise((_, reject) => {
            timer = setTimer(() => reject(new Error(`no answer within ${waitMs} ms`)), waitMs);
            if (timer && timer.unref) timer.unref();
        });
        answer.catch(() => {});
        return Promise.race([answer, late]).finally(() => clearTimer(timer));
    }

    // This process's own minute per share: the process scope, and the fallback when Valkey fails.
    const windows = new Map();   // share id → { start, count }
    function overRateHere(shareId) {
        const t = now();
        const w = windows.get(shareId);
        if (!w || t - w.start >= 60_000) { windows.set(shareId, { start: t, count: 1 }); return false; }
        w.count++;
        return w.count > perMinute;
    }
    async function overRate(share) {
        if (!store || (health.since !== null && now() < health.retryAt)) return overRateHere(share.id);
        try {
            const r = await bounded(() => store.hit('share', share.id, [['minute', perMinute, 60]], Math.floor(now() / 1000)));
            worked();
            return Boolean(r && r.limited);
        } catch (err) {
            failed('requests', err);
            return overRateHere(share.id);
        }
    }

    // `${day}\n${owner}` → { owner, day, mine: every byte this process moved, settled: the part Valkey holds,
    //                         others: what the other replicas had moved at the last answer, readAt, busy }
    const entries = new Map();
    let current = null;
    function entry(owner, d = today()) {
        if (d !== current) {
            current = d;
            // In this process only, an earlier day is over; shared, sync() drops it once Valkey holds its bytes.
            if (!shared) entries.clear();
        }
        const k = `${d}\n${owner}`;
        let e = entries.get(k);
        if (!e) { e = { owner, day: d, mine: 0, settled: 0, others: 0, readAt: -Infinity, busy: null }; entries.set(k, e); }
        return e;
    }
    function addBytes(owner, n) { if (n > 0) entry(owner).mine += n; }

    /** Write this process's running total for one owner and day, and read the other replicas' (one at a time). */
    function settle(e) {
        if (e.busy) return e.busy;
        const value = e.mine;
        e.readAt = now();
        e.busy = (async () => {
            try {
                const r = await bounded(() => client.ovShareBytes(1, valkey.key('share-bytes', e.day, e.owner), replica, String(value), String(DAY_TTL_S)));
                const sum = Number(r[0]); const stored = Number(r[1]);
                if (!Number.isFinite(sum) || !Number.isFinite(stored)) throw new Error('unexpected answer');
                e.settled = Math.max(e.settled, stored);
                e.others = Math.max(0, sum - stored);
                worked();
            } catch (err) {
                failed('bytes', err);
            } finally {
                e.busy = null;
            }
        })();
        return e.busy;
    }

    async function overBytes(owner) {
        const e = entry(owner);
        if (shared && now() - e.readAt >= syncMs && !(health.since !== null && now() < health.retryAt)) await settle(e);
        return e.others + e.mine >= perDay;
    }

    async function sync() {
        if (!shared) return;
        const d = today();
        await Promise.all([...entries].map(async ([k, e]) => {
            if (e.busy) await e.busy;
            if (e.mine > e.settled) await settle(e);
            if (e.day === d || e.day === current) return;
            if (e.settled >= e.mine) entries.delete(k);
            else if (Date.parse(d) - Date.parse(e.day) >= DAY_TTL_S * 1000) {
                // Its key has expired by now: nothing left to settle it against.
                entries.delete(k);
                log.warn(`[OpenVibe.Connect] shared share limits: ${e.mine - e.settled} bytes of ${e.day} never reached Valkey`);
            }
        }));
    }
    const timer = shared ? setInterval(() => { sync().catch(() => {}); }, syncMs) : null;
    if (timer) timer.unref();
    async function stop() {
        if (timer) clearInterval(timer);
        await sync();
        let left = 0;
        for (const e of entries.values()) left += Math.max(0, e.mine - e.settled);
        if (left) log.warn(`[OpenVibe.Connect] shared share limits: ${left} bytes not settled on Valkey at stop`);
    }

    function status() {
        const counting = shared && health.since === null ? 'shared' : 'process';
        return { scope: shared ? 'shared' : 'process', counting, failures: health.failures, since: health.since === null ? null : new Date(health.since).toISOString() };
    }

    return { overRate, addBytes, overBytes, sync, stop, status, scope: shared ? 'shared' : 'process' };
}

module.exports = { createShareLimits };
