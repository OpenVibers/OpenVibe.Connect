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
 *                      { counting: 'shared' | 'process' | 'unverified', failures, since, unsettled }
 *                      (unsettled: requests of this minute or bytes counted here that Valkey has not confirmed)
 *   scope              'process' | 'shared'
 *
 * Process scope (the default: CONNECT_SHARED_LIMITS unset). Counted in this process's memory, which is right only
 * for a single-process deployment: a second replica would give every share and owner a second allowance.
 *
 * Shared scope (CONNECT_SHARED_LIMITS=1, needs VALKEY_URL). Every replica counts together on Valkey, both counters
 * with one model: each process keeps its own running total (requests through a share per fixed UTC minute; bytes
 * per owner and UTC day) and writes it into its own field of one hash; a script keeps the larger value, so a retry,
 * a late reply, a command resent after a reconnect or a second write never counts the same request or byte twice,
 * and answers every replica's sum.
 *   - a request takes its number in this process's minute before it asks (n), and is checked and counted in one step
 *     on that hash as "this replica's n-th request": refused when the sum without it has reached the minute; either
 *     way this replica's field becomes at least n. A request's count is thus absolute, never "one more": the same
 *     question arriving late, twice, or after the recovery write that already carries it settles one count, and
 *     the same question asked twice gets the same answer (a request never counts against itself; Valkey keeps which
 *     numbers it admitted). As in the process scope, a refused request counts too; it comes only once the minute is
 *     full, so it changes no answer;
 *   - bytes are written about once a second and on each check that is a second old; an owner over the allowance is
 *     refused on every replica within about a second. Bytes moved before midnight are settled on their own day, and
 *     stop() waits for a write already on its way before the last one.
 * Every wait on Valkey is bounded (waitMs). A Valkey error or a slow answer never blocks a share and never opens a
 * limit: the same running total goes on in this process, against what the other replicas had at Valkey's last
 * answer, and the next answer folds what was counted here into Valkey. So a request or a byte is counted once, in
 * one total, whichever side of a failure or a recovery it falls on.
 *
 * status() is per counter and current: a counter is 'process' from its own failure until its own calls answer
 * again and Valkey holds what it counted here meanwhile ('unverified': none of its calls has answered yet; a Valkey
 * ping verifies neither counter). One counter's success never clears the other's failure. While a counter fails or
 * has not answered yet, sync() asks Valkey with that counter's script once a second, so it settles without traffic.
 */
const crypto = require('node:crypto');

const DAY_TTL_S = 2 * 86400;
const MINUTE_MS = 60_000;
const MINUTE_TTL_S = 120;
// KEYS[1] the hash (a share's minute, an owner's day); ARGV: this replica's field, its running total n, the TTL, the
// limit (0: settle only; otherwise n is this replica's n-th request). Either way the field becomes the larger of what
// it holds and n, so the same call twice counts once. With a limit, KEYS[2] is this replica's bitmap of the numbers
// it admitted in that minute, and the request is refused when every replica's sum without it has reached the limit:
// this replica counts as its requests other than this one (n - 1, or one less than what it holds once that already
// carries n), so a request never refuses itself. A number admitted once is admitted again by the same call (a retry,
// a reply lost on a reconnect): the decision is made once and the bitmap keeps it; a refusal stays one, since a sum
// only grows. Only admitted numbers are marked, and an admitted n is at most the limit, so the bitmap stays small.
// Returns { every replica's sum, this replica's stored total, 1 when refused } (sum and total as strings).
const COUNT_SCRIPT = `
local stored = tonumber(redis.call('HGET', KEYS[1], ARGV[1]) or '0')
local others = 0 - stored
for _, x in ipairs(redis.call('HVALS', KEYS[1])) do others = others + tonumber(x) end
local n = tonumber(ARGV[2])
local max = tonumber(ARGV[4])
local refused = 0
if max > 0 and redis.call('GETBIT', KEYS[2], n) == 0 then
  local before = n - 1
  if stored > n then before = stored - 1 end
  if others + before >= max then
    refused = 1
  else
    redis.call('SETBIT', KEYS[2], n, 1)
    redis.call('EXPIRE', KEYS[2], tonumber(ARGV[3]))
  end
end
local cur = stored
if n > cur then cur = n end
if cur > stored then redis.call('HSET', KEYS[1], ARGV[1], tostring(cur)) end
if cur > 0 then redis.call('EXPIRE', KEYS[1], tonumber(ARGV[3])) end
return { tostring(others + cur), tostring(cur), refused }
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
    /** One script call: { sum, mine (this replica's stored total), refused }, or a throw. keys: the hash, and with a
     *  limit this replica's admitted bitmap. */
    async function count(keys, total, ttl, limit) {
        const r = await bounded(() => client.ovShareCount(keys.length, ...keys, replica, String(total), String(ttl), String(limit)));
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

    // Shared scope: `${minute}\n${share}` → { share, start, mine: every request through this process in that fixed
    // minute (numbered before it asks), settled: the part Valkey holds, held: the highest number counted here without
    // Valkey's answer (its question may still land: it lands as the same number), others: the other replicas' at
    // the last answer }.
    const minutes = new Map();
    const minuteStart = () => Math.floor(now() / MINUTE_MS) * MINUTE_MS;
    function minute(shareId) {
        const start = minuteStart();
        const k = `${start}\n${shareId}`;
        let m = minutes.get(k);
        if (!m) { m = { share: shareId, start, mine: 0, settled: 0, held: 0, others: 0 }; minutes.set(k, m); }
        return m;
    }
    const minuteKey = (m) => valkey.key('share-requests', String(m.start / 1000), m.share);
    const admittedKey = (m) => valkey.key('share-admitted', String(m.start / 1000), m.share, replica);
    function answered(m, r) {
        m.settled = Math.max(m.settled, r.mine);
        m.mine = Math.max(m.mine, r.mine);
        m.others = Math.max(m.others, r.sum - r.mine);
    }
    async function overRate(share) {
        if (!shared) return overRateHere(share.id);
        const m = minute(share.id);
        const n = ++m.mine;
        if (!resting('requests')) {
            try {
                const r = await count([minuteKey(m), admittedKey(m)], n, MINUTE_TTL_S, perMinute);
                answered(m, r);
                worked('requests');
                return r.refused;
            } catch (err) {
                // Whether Valkey counted it is not known: it is counted here as number n, which is what Valkey
                // holds for it if the question lands after all, and what the next answer settles.
                m.held = Math.max(m.held, n);
                failed('requests', err);
            }
        } else {
            m.held = Math.max(m.held, n);
        }
        // The same minute, counted here: the other replicas' requests at Valkey's last answer plus every request
        // through this process before this one.
        return m.others + n - 1 >= perMinute;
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
            for (const m of minutes.values()) if (m.start === start && m.held > m.settled) n++;
        } else {
            for (const e of entries.values()) if (e.failed) n++;
        }
        return n;
    }
    /** How much a counter counted here that Valkey has not confirmed: requests of this minute, or bytes. */
    function unsettled(name) {
        let n = 0;
        if (name === 'requests') {
            const start = minuteStart();
            for (const m of minutes.values()) if (m.start === start) n += Math.max(0, m.held - m.settled);
        } else {
            for (const e of entries.values()) if (e.failed) n += Math.max(0, e.mine - e.settled);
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
                const r = await count([valkey.key('share-bytes', e.day, e.owner)], value, DAY_TTL_S, 0);
                e.settled = Math.max(e.settled, r.mine);
                // The other replicas' totals only grow in a day: a smaller sum (the key evicted, Valkey restarted
                // empty) never gives back what they had moved.
                e.others = Math.max(e.others, r.sum - r.mine);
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

    /** A counter that fails or has not answered yet, with nothing to settle, asks Valkey with its own script
     *  (writing nothing). */
    async function probe(name) {
        try {
            await count([valkey.key(`share-${name}`, 'probe')], 0, MINUTE_TTL_S, 0);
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
            // Only what was counted here without an answer: a request still asking settles itself.
            if (m.held <= m.settled) return;
            asked.requests = true;
            try {
                answered(m, await count([minuteKey(m)], m.held, MINUTE_TTL_S, 0));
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
        const ask = (n) => !asked[n] && ((failing[n] && health[n].since !== null) || health[n].answeredAt === null);
        await Promise.all(['requests', 'bytes'].filter(ask).map(probe));
    }
    const timer = shared ? setInterval(() => { sync().catch(() => {}); }, syncMs) : null;
    if (timer) timer.unref();
    async function stop() {
        if (timer) clearInterval(timer);
        // Process scope: nothing goes to Valkey, so nothing is left unsettled.
        if (!shared) return;
        await sync();
        let left = 0;
        for (const e of entries.values()) left += Math.max(0, e.mine - e.settled);
        if (left) log.warn(`[OpenVibe.Connect] shared share limits: ${left} bytes not settled on Valkey at stop`);
    }

    const iso = (t) => (t === null ? null : new Date(t).toISOString());
    function counter(name) {
        const h = health[name];
        if (!shared) return { counting: 'process', failures: 0, since: null, unsettled: 0 };
        const counting = h.since !== null || held(name) ? 'process' : h.answeredAt === null ? 'unverified' : 'shared';
        return { counting, failures: h.failures, since: iso(h.since), unsettled: unsettled(name) };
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
