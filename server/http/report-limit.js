'use strict';
/**
 * The report form's limit (CON-9, plan 111): a few tries of the form an hour from one network address. A try counts
 * whether or not a report goes in (a wrong address counts too); a refused one does not count. The count lives in this
 * process's memory only, never in the database, and an address is forgotten an hour after the last try it counted
 * (sooner if Connect restarts or 10,000 other addresses push it out). Entries stay in the order of their newest try, so
 * the first one is always the next to expire: one timer, armed for that moment, forgets it even when nobody uses the
 * form again. Before this, an idle address stayed until the next try from anyone swept it, which /rules could not
 * honestly describe.
 *
 *   const limit = createReportLimit({ now, setTimer, clearTimer });
 *   limit.over(req.ip) → true when that address has used its tries for this hour (this try is refused, not counted)
 *   limit.size()       → how many addresses are held now
 *   limit.stop()       → clears the timer (the process stop)
 */
const HOUR_MS = 3600_000;

const unrefTimer = (fn, ms) => { const t = setTimeout(fn, ms); if (t && t.unref) t.unref(); return t; };

function createReportLimit({ perHour = 5, windowMs = HOUR_MS, max = 10_000, now = () => Date.now(), setTimer = unrefTimer, clearTimer = clearTimeout } = {}) {
    const hits = new Map();   // address → its counted tries inside the hour, oldest first; the map oldest-newest first
    let timer = null;
    const sweep = (cut) => {
        for (const [key, times] of hits) {
            if (times[times.length - 1] > cut) break;
            hits.delete(key);
        }
    };
    // The first entry expires first; later entries never expire sooner, so one pending timer is always early enough.
    const arm = () => {
        if (timer || !hits.size) return;
        const first = hits.values().next().value;
        const due = first[first.length - 1] + windowMs;
        timer = setTimer(() => { timer = null; sweep(now() - windowMs); arm(); }, Math.max(0, due - now()));
    };
    function over(address) {
        const at = now(), cut = at - windowMs;
        sweep(cut);
        const key = String(address || '');
        const recent = (hits.get(key) || []).filter((t) => t > cut);
        if (recent.length >= perHour) return true;
        recent.push(at);
        hits.delete(key);
        hits.set(key, recent);
        if (hits.size > max) hits.delete(hits.keys().next().value);
        arm();
        return false;
    }
    function size() { return hits.size; }
    function stop() { if (timer) clearTimer(timer); timer = null; }
    return { over, size, stop, perHour };
}

module.exports = { createReportLimit, HOUR_MS };
