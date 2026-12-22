'use strict';
/**
 * The report form's limit (CON-9, plan 111): a few reports an hour from one network address. The count lives in
 * this process's memory only, never in the database, and an address is forgotten an hour after its newest report
 * (sooner if Connect restarts). Entries stay in the order of their newest report, so each sweep stops at the first
 * one still inside the hour. Before this, an address that stopped reporting stayed in memory until Connect
 * restarted or 10,000 others pushed it out, which /rules could not honestly describe.
 *
 *   const limit = createReportLimit({ now });
 *   limit.over(req.ip) → true when that address has used its reports for this hour (the report is refused)
 *   limit.size()       → how many addresses are held now (after forgetting the ones older than an hour)
 */
const HOUR_MS = 3600_000;

function createReportLimit({ perHour = 5, windowMs = HOUR_MS, max = 10_000, now = () => Date.now() } = {}) {
    const hits = new Map();   // address → its report times inside the hour, oldest first; the map oldest-newest first
    const sweep = (cut) => {
        for (const [key, times] of hits) {
            if (times[times.length - 1] > cut) break;
            hits.delete(key);
        }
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
        return false;
    }
    function size() { sweep(now() - windowMs); return hits.size; }
    return { over, size, perHour };
}

module.exports = { createReportLimit, HOUR_MS };
