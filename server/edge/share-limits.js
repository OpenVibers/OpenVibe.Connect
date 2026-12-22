'use strict';

/**
 * A share's requests per minute (config.shares.perMinute) and the bytes an owner's shares may move in a UTC day
 * (config.shares.bytesPerDay), counted where every serving process sees the same numbers.
 *
 *   overRate(share)    → Promise<boolean>   one request through the share; true when over its minute
 *   addBytes(owner, n)                      bytes moved for that owner (either direction)
 *   overBytes(owner)   → Promise<boolean>   true when the owner has used today's allowance
 *   sync()             settle this process's counts now      stop()   the last settle
 *   status()           where each counter counts now, for readiness:
 *                      { scope, counting, failures, since, counters: { requests, bytes } }, each counter
 *                      { counting: 'shared' | 'process' | 'unverified', failures, since }
 *   scope              'process' | 'shared'
 *
 * Process scope (the default: CONNECT_SHARED_LIMITS unset). Counted in this process's memory, which is right only
 * for a single-process deployment: a second replica would give every share and owner a second allowance.
 *
 * Shared scope (CONNECT_SHARED_LIMITS=1, needs VALKEY_URL). Every replica counts together on Valkey, both counters
 * with one model: each process keeps its own running total (accepted requests per share and fixed UTC minute; bytes
 * per owner and UTC day) and writes it into its own field of one hash; a script keeps the larger value, so a retry,
 * a late reply or a second write never counts the same request or byte twice, and answers every replica's sum.
 *   - a request is checked and counted in one step on that hash (refused when the sum has reached the minute);
 *   - bytes are written about once a second and on each check that is a second old; an owner over the allowance is
 *     refused on every replica within about a second. Bytes moved before midnight are settled on their own day, and
 *     stop() waits for a write already on its way before the last one.
 * Every wait on Valkey is bounded (waitMs). A Valkey error or a slow answer never blocks a share and never opens a
 * limit: the same running total goes on in this process, against what the other replicas had at Valkey's last
 * answer, and the next answer folds what was counted here into Valkey. So a request or a byte is counted once, in
 * one total, whichever side of a failure or a recovery it falls on.
 *
 * status() is per counter and current: a counter is 'process' from its own failure until its own calls answer
 * again and Valkey holds what it counted here meanwhile ('unverified': no call has answered yet). One counter's
 * success never clears the other's failure. While a counter fails, sync() asks Valkey with that counter's script
 * once a second, so it recovers without traffic.
 */
const crypto = require('node:crypto');

const DAY_TTL_S = 2 * 86400;
const MINUTE_MS = 60_000;
const MINUTE_TTL_S = 120;
// KEYS[1] the hash (a share's minute, an owner's day); ARGV: this replica's field, its running total, the TTL, the
// limit (0: settle only; otherwise count one more unless every replica's sum has reached it). Keeps the larger total
// and returns { every replica's sum, this replica's stored total, 1 when refused } (sum and total as strings).
const COUNT_SCRIPT = `
local stored = tonumber(redis.call('HGET', KEYS[1], ARGV[1]) or '0')
local cur = stored
local v = tonumber(ARGV[2])
if v > cur then cur = v end
local sum = cur - stored
for _, x in ipairs(redis.call('HVALS', KEYS[1])) do sum = sum + tonumber(x) end
local max = tonumber(ARGV[4])
local refused = 0
if max > 0 then
  if sum >= max then refused = 1 else cur = cur + 1; sum = sum + 1 end
end
if cur > stored then redis.call('HSET', KEYS[1], ARGV[1], tostring(cur)) end
if cur > 0 then redis.call('EXPIRE', KEYS[1], tonumber(ARGV[3])) end
return { tostring(sum), tostring(cur), refused }
`;

function createShareLimits({
    config, valkey = null, log = console, now = () => Date.now(), syncMs = 1000, waitMs = 250,
    setTimer = setTimeout, clearTimer = clearTimeout, replica = crypto.randomUUID(),
}) {
    const shared = Boolean(config.shares.sharedLimits && valkey);
    const perMinute = config.shares.perMinute;
    const perDay = config.shares.bytesPerDay;
    const client = shared ? valkey.client : null;
    if (client && typeof client.ovShareCount !== 'function') client.defineCommand('ovShareCount', { lua: COUNT_SCRIPT });
    const today = () => new Date(now()).toISOString().slice(0, 10);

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
    /** One script call: { sum, mine (this replica's stored total), refused }, or a throw. */
    async function count(key, total, ttl, limit) {
        const r = await bounded(() => client.ovShareCount(1, key, replica, String(total), String(ttl), String(limit)));
        const sum = Number(r && r[0]); const mine = Number(r && r[1]);
        if (!Number.isFinite(sum) || !Number.isFinite(mine)) throw new Error('unexpected answer');
        return { sum, mine, refused: Number(r[2]) === 1 };
    }

    // Each counter's own health: since when (and how often) its calls failed, null once its calls answer again and
    // Valkey holds what it counted here meanwhile. During a failure a request asks Valkey again at most once per
    // syncMs, so an outage does not add waitMs to every request.
    const health = {
        requests: { failures: 0, since: null, retryAt: 0, answeredAt: null },
        bytes: { failures: 0, since: null, retryAt: 0, answeredAt: null },
    };
    const resting = (name) => health[name].since !== null && now() < health[name].retryAt;
    function failed(name, err) {
        const h = health[name];
        h.failures++;
        if (h.since === null) h.since = now();
        h.retryAt = now() + syncMs;
        if (h.failures === 1 || h.failures % 100 === 0) log.warn(`[OpenVibe.Connect] shared share limits failed (${name}: ${err.message}); counting in this process`);
    }
    function worked(name) {
        const h = health[name];
        h.answeredAt = now();
        if (h.since === null || held(name)) return;
        h.since = null;
        if (log.info) log.info(`[OpenVibe.Connect] shared share limits answer again (${name}); counting on Valkey`);
    }

    // This process's own minute per share, anchored on its first request: the process scope only.
    const windows = new Map();   // share id → { start, count }
    function overRateHere(shareId) {
        const t = now();
        const w = windows.get(shareId);
        if (!w || t - w.start >= 60_000) { windows.set(shareId, { start: t, count: 1 }); return false; }
        w.count++;
        return w.count > perMinute;
    }

    // Shared scope: `${minute}\n${share}` → { share, start, mine: every request this process let through in that
    // fixed minute, settled: the part Valkey holds, others: the other replicas' at the last answer }.
    const minutes = new Map();
    const minuteStart = () => Math.floor(now() / MINUTE_MS) * MINUTE_MS;
    function minute(shareId) {
        const start = minuteStart();
        const k = `${start}\n${shareId}`;
        let m = minutes.get(k);
        if (!m) { m = { share: shareId, start, mine: 0, settled: 0, others: 0 }; minutes.set(k, m); }
        return m;
    }
    const minuteKey = (m) => valkey.key('share-requests', String(m.start / 1000), m.share);
    function answered(m, r) {
        m.settled = Math.max(m.settled, r.mine);
        m.mine = Math.max(m.mine, r.mine);
        m.others = Math.max(m.others, r.sum - r.mine);
    }
    async function overRate(share) {
        if (!shared) return overRateHere(share.id);
        const m = minute(share.id);
        if (!resting('requests')) {
            try {
                const r = await count(minuteKey(m), m.mine, MINUTE_TTL_S, perMinute);
                answered(m, r);
                worked('requests');
                return r.refused;
            } catch (err) {
                failed('requests', err);
            }
        }
        // The same minute, counted here: the other replicas' requests at Valkey's last answer plus every request
        // this process let through; Valkey gets this total with the next answer.
        if (m.others + m.mine >= perMinute) return true;
        m.mine++;
        return false;
    }

    // `${day}\n${owner}` → { owner, day, mine: every byte this process moved, settled: the part Valkey holds,
    //                         others: what the other replicas had moved at the last answer, readAt, busy,
    //                         failed: its last write failed (Valkey may lack some of its bytes) }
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
        if (!e) { e = { owner, day: d, mine: 0, settled: 0, others: 0, readAt: -Infinity, busy: null, failed: false }; entries.set(k, e); }
        return e;
    }
    function addBytes(owner, n) { if (n > 0) entry(owner).mine += n; }

    /** What a counter holds here that Valkey may not have: requests of this minute, owners whose write failed. */
    function held(name) {
        let n = 0;
        if (name === 'requests') {
            const start = minuteStart();
            for (const m of minutes.values()) if (m.start === start && m.mine > m.settled) n++;
        } else {
            for (const e of entries.values()) if (e.failed) n++;
        }
        return n;
    }

    /** Write this process's running total for one owner and day, and read the other replicas' (one at a time). */
    function settle(e) {
        if (e.busy) return e.busy;
        const value = e.mine;
        e.readAt = now();
        e.busy = (async () => {
            try {
                const r = await count(valkey.key('share-bytes', e.day, e.owner), value, DAY_TTL_S, 0);
                e.settled = Math.max(e.settled, r.mine);
                e.others = Math.max(0, r.sum - r.mine);
                e.failed = false;
                worked('bytes');
            } catch (err) {
                e.failed = true;
                failed('bytes', err);
            } finally {
                e.busy = null;
            }
        })();
        return e.busy;
    }

    async function overBytes(owner) {
        const e = entry(owner);
        if (shared && now() - e.readAt >= syncMs && !resting('bytes')) await settle(e);
        return e.others + e.mine >= perDay;
    }

    /** A failing counter with nothing left to settle asks Valkey with its own script (writing nothing). */
    async function probe(name) {
        try {
            await count(valkey.key(`share-${name}`, 'probe'), 0, MINUTE_TTL_S, 0);
            worked(name);
        } catch (err) {
            failed(name, err);
        }
    }

    async function sync() {
        if (!shared) return;
        const d = today();
        const start = minuteStart();
        const failing = { requests: health.requests.since !== null, bytes: health.bytes.since !== null };
        const asked = { requests: false, bytes: false };
        const requests = [...minutes].map(async ([k, m]) => {
            // A minute that is over limits nothing any more.
            if (m.start !== start) { minutes.delete(k); return; }
            if (m.mine <= m.settled) return;
            asked.requests = true;
            try {
                answered(m, await count(minuteKey(m), m.mine, MINUTE_TTL_S, 0));
                worked('requests');
            } catch (err) {
                failed('requests', err);
            }
        });
        const bytes = [...entries].map(async ([k, e]) => {
            if (e.busy) await e.busy;
            if (e.mine > e.settled || e.failed) { asked.bytes = true; await settle(e); }
            if (e.day === d || e.day === current) return;
            if (e.settled >= e.mine) entries.delete(k);
            else if (Date.parse(d) - Date.parse(e.day) >= DAY_TTL_S * 1000) {
                // Its key has expired by now: nothing left to settle it against.
                entries.delete(k);
                log.warn(`[OpenVibe.Connect] shared share limits: ${e.mine - e.settled} bytes of ${e.day} never reached Valkey`);
            }
        });
        await Promise.all([...requests, ...bytes]);
        await Promise.all(['requests', 'bytes'].filter((n) => failing[n] && !asked[n] && health[n].since !== null).map(probe));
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

    const iso = (t) => (t === null ? null : new Date(t).toISOString());
    function counter(name) {
        const h = health[name];
        if (!shared) return { counting: 'process', failures: 0, since: null };
        const counting = h.since !== null || held(name) ? 'process' : h.answeredAt === null ? 'unverified' : 'shared';
        return { counting, failures: h.failures, since: iso(h.since) };
    }
    function status() {
        const counters = { requests: counter('requests'), bytes: counter('bytes') };
        const all = Object.values(counters);
        const counting = all.some((c) => c.counting === 'process') ? 'process' : all.every((c) => c.counting === 'shared') ? 'shared' : 'unverified';
        const since = all.map((c) => c.since).filter(Boolean).sort()[0] || null;
        return { scope: shared ? 'shared' : 'process', counting, failures: all.reduce((n, c) => n + c.failures, 0), since, counters };
    }

    return { overRate, addBytes, overBytes, sync, stop, status, scope: shared ? 'shared' : 'process' };
}

module.exports = { createShareLimits };
