'use strict';

/**
 * A share's requests per minute (config.shares.perMinute) and the bytes an owner's shares may move in a UTC day
 * (config.shares.bytesPerDay), counted where every serving process sees the same numbers.
 *
 *   overRate(share)    → Promise<boolean>   one request through the share; true when over its minute
 *   addBytes(owner, n)                      bytes moved for that owner (either direction)
 *   overBytes(owner)   → Promise<boolean>   true when the owner has used today's allowance
 *   sync()             push this process's bytes now        stop()   the last push
 *   scope              'process' | 'shared'
 *
 * Process scope (the default: CONNECT_SHARED_LIMITS unset). Counted in this process's memory, which is right only
 * for a single-process deployment: a second replica would give every share and owner a second allowance.
 *
 * Shared scope (CONNECT_SHARED_LIMITS=1, needs VALKEY_URL). Every replica counts together on Valkey:
 *   - requests use openvibe-sdk/limits' Valkey store (one atomic check-and-count per request, fixed minutes);
 *   - bytes: each process adds what it moved to the owner's daily total (INCRBY) about once a second and reads the
 *     total back, so an owner over the allowance is refused on every replica within about a second.
 * A Valkey error never blocks a share and never opens a limit: that request, or those bytes, count in this process.
 */
const { createValkeyLimitStore } = require('openvibe-sdk/limits');

const DAY_TTL_S = 2 * 86400;

function createShareLimits({ config, valkey = null, log = console, now = () => Date.now(), syncMs = 1000 }) {
    const shared = Boolean(config.shares.sharedLimits && valkey);
    const perMinute = config.shares.perMinute;
    const perDay = config.shares.bytesPerDay;
    const store = shared ? createValkeyLimitStore(valkey) : null;
    const today = () => new Date(now()).toISOString().slice(0, 10);
    let failures = 0;
    function failed(what, err) {
        failures++;
        if (failures === 1 || failures % 100 === 0) log.warn(`[OpenVibe.Connect] shared share limits failed (${what}: ${err.message}); counting in this process`);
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
        if (!store) return overRateHere(share.id);
        try {
            const r = await store.hit('share', share.id, [['minute', perMinute, 60]], Math.floor(now() / 1000));
            return Boolean(r && r.limited);
        } catch (err) {
            failed('requests', err);
            return overRateHere(share.id);
        }
    }

    // owner subject → { day, total: the shared total last read (or 0), pending: not pushed yet, inflight, readAt }
    const owners = new Map();
    function entry(owner) {
        const d = today();
        let e = owners.get(owner);
        if (!e || e.day !== d) { e = { day: d, total: 0, pending: 0, inflight: 0, readAt: 0 }; owners.set(owner, e); }
        return e;
    }
    const bytesKey = (day, owner) => valkey.key('bytes', day, owner);
    function addBytes(owner, n) { if (n > 0) entry(owner).pending += n; }
    async function overBytes(owner) {
        const e = entry(owner);
        if (shared && now() - e.readAt >= syncMs) {
            e.readAt = now();
            try { e.total = Math.max(e.total, Number(await valkey.client.get(bytesKey(e.day, owner))) || 0); } catch (err) { failed('bytes', err); }
        }
        return e.total + e.pending + e.inflight >= perDay;
    }

    async function push(owner, e) {
        const n = e.pending;
        e.pending = 0;
        e.inflight += n;
        try {
            const key = bytesKey(e.day, owner);
            const total = Number(await valkey.client.incrby(key, n));
            await valkey.client.expire(key, DAY_TTL_S);
            e.total = Math.max(e.total, total);
            e.readAt = now();
        } catch (err) {
            e.pending += n;
            failed('bytes', err);
        } finally {
            e.inflight -= n;
        }
    }
    async function sync() {
        if (!shared) return;
        const d = today();
        const work = [];
        for (const [owner, e] of owners) {
            if (e.day !== d) owners.delete(owner);
            else if (e.pending) work.push(push(owner, e));
        }
        await Promise.all(work);
    }
    const timer = shared ? setInterval(() => { sync().catch(() => {}); }, syncMs) : null;
    if (timer) timer.unref();
    function stop() { if (timer) clearInterval(timer); return sync(); }

    return { overRate, addBytes, overBytes, sync, stop, scope: shared ? 'shared' : 'process' };
}

module.exports = { createShareLimits };
