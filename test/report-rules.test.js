'use strict';
// Plan 111: the rules for shares and how a report is handled are public at /rules, with OpenVibe's contact and
// copyright addresses from openvibe-shared/legal. It says a person decides, the automatic check only files a report,
// when that check runs and when it does not, the form's limit (tries, not reports) and how long it holds an address,
// what the report keeps, that the request log is separate, which addresses name a share, and that public shares are
// still off. The report form and the front door link it; the sitemap and llms.txt list it, and it is indexable like
// every page the sitemap lists.
//   node test/report-rules.test.js
const assert = require('assert');
const legal = require('openvibe-shared/legal');
const { boot } = require('./helpers/boot');
const { check, done } = require('./helpers/check');
const { REPORT_REASONS } = require('../server/shares');
const { createReportLimit, HOUR_MS } = require('../server/http/report-limit');
const { createProbe } = require('../server/probe');

/** A clock and timers that only move when the test says so: no sleeps. */
function fakeTime(start = 1_000_000) {
    let at = start, seq = 0;
    const pending = new Map();
    return {
        now: () => at,
        setTimer: (fn, ms) => { const id = ++seq; pending.set(id, { fn, due: at + ms }); return id; },
        clearTimer: (id) => { pending.delete(id); },
        pending: () => pending.size,
        /** Move the clock forward, running every timer that falls due on the way, in order. */
        advance(ms) {
            const end = at + ms;
            for (;;) {
                const next = [...pending.entries()].filter(([, t]) => t.due <= end).sort((a, b) => a[1].due - b[1].due)[0];
                if (!next) break;
                pending.delete(next[0]);
                at = Math.max(at, next[1].due);
                next[1].fn();
            }
            at = end;
        },
    };
}

(async () => {
    const t = await boot();
    try {
        await check('anyone reads the rules without signing in', async () => {
            const r = await t.get('/rules');
            assert.strictEqual(r.status, 200);
            assert.match(r.text, /<h1>Rules and reports<\/h1>/);
            for (const [k, v] of Object.entries(REPORT_REASONS)) {
                if (k !== 'other') assert.ok(r.text.includes(`<li>${v}</li>`), `the rules name: ${v}`);
            }
            assert.ok(r.text.includes(`href="mailto:${legal.CONTACT_EMAIL}"`), 'the abuse contact, from Shared');
            assert.ok(r.text.includes(`href="mailto:${legal.CONTACT}"`), 'the copyright contact, from Shared');
            assert.match(r.text, /<a class="cn-btn" href="\/report">/);
        });

        await check('it says who decides, what the form keeps, and that public shares are off', async () => {
            const text = (await t.get('/rules')).text;
            assert.match(text, /A person on OpenVibe staff reads every report and either closes the share or dismisses the report\./);
            assert.match(text, /It never closes a share by itself\./);
            assert.doesNotMatch(text, /never stored/, 'the request log keeps addresses; the page must not say otherwise');
            assert.match(text, /<b>The report<\/b> keeps the share's address, what is wrong and what you wrote\. If you are signed in, it keeps your account so staff can follow up\. It never keeps your network address\./);
            assert.match(text, /<b>The form's limit<\/b> takes five tries an hour from one network address\. A try counts whether or not a report goes in \(a mistyped address counts too\); one that is turned away does not\. Connect keeps this count in its memory only, never in its database, and forgets the address an hour after the last try it counted, or sooner when Connect restarts \(which also starts the count again\)\./);
            assert.match(text, /<b>The web server's request log<\/b> records your network address with every request to OpenVibe, this form included, and keeps it for the limited rolling period the <a href="\/privacy">privacy policy<\/a> describes\. It is separate from the report and from the form's count\./);
            assert.doesNotMatch(text, /five reports an hour/, 'the limit counts tries of the form, not reports');
            assert.match(text, /Public shares<\/h2>\n<p>There are none yet\./);
        });

        await check('a sitemap page is indexable: /rules is not noindex', async () => {
            const r = await t.get('/rules');
            assert.match(r.text, /<meta name="robots" content="index, follow"/);
            assert.doesNotMatch(r.text, /noindex/);
            assert.doesNotMatch((await t.get('/robots.txt')).text, /Disallow: \/rules/);
        });

        await check('aliases-and-check-cadence: a report may give either address, and the page claims no more', async () => {
            const text = (await t.get('/rules')).text;
            // The test server's main domain is openvibe.website; CONNECT_SHARE_DOMAINS' default adds openvibe.link.
            assert.ok(text.includes("with the share's address. It ends in .openvibe.website; the same name ending in .openvibe.link is the same share, and a report may give either."), 'both addresses, without CONNECT_REDIRECT_LEGACY');
            assert.doesNotMatch(text, /a share answers at each of these/, 'an address that forwards does not answer');
            assert.doesNotMatch(text, /forwards to/, 'nothing forwards while CONNECT_REDIRECT_LEGACY is off');
            const made = await t.makeShare(t.network.addUser('ria_rules'), { label: 'shop', port: 3000 });
            const other = made.share.host.replace(/\.openvibe\.website$/, '.openvibe.link');
            assert.notStrictEqual(other, made.share.host);
            const sent = await t.get('/report', { origin: 'https://connect.openvibe.website', form: { host: other, reason: 'phishing' } });
            assert.strictEqual(sent.status, 201, 'a report by the other domain\'s address finds the share');
            assert.match(text, /reads the share's front page once, unless it already tried for that share in the past day\. It does not read on a schedule: while the computer stays connected the page is not read again, and a read that fails \(the computer left, or the app did not answer\) is not tried again until a later connection\./);
            assert.match(text, /When it last tried each share is kept in memory only, so after Connect restarts, or when it is tracking a very long list of shares, a share can be read again sooner\./);
            assert.doesNotMatch(text, /at most once a day for each share/, 'no daily promise: it reads only when a computer connects');
        });

        await check('aliases-and-check-cadence: with CONNECT_REDIRECT_LEGACY the page says the other address forwards, and it does', async () => {
            const r = await boot({ env: { CONNECT_REDIRECT_LEGACY: '1' } });
            try {
                const text = (await r.get('/rules')).text;
                assert.ok(text.includes("It ends in .openvibe.website; the same name ending in .openvibe.link is the same share (that address forwards to the .openvibe.website one), and a report may give either."));
                const made = await r.makeShare(r.network.addUser('ria_fwd'), { label: 'shop', port: 3000 });
                const other = made.share.host.replace(/\.openvibe\.website$/, '.openvibe.link');
                const hop = await r.share(other, '/x?y=1');
                assert.strictEqual(hop.status, 302, 'the other address forwards rather than answering');
                assert.strictEqual(hop.headers.location, `https://${made.share.host}/x?y=1`);
                const sent = await r.get('/report', { origin: 'https://connect.openvibe.website', form: { host: other, reason: 'phishing' } });
                assert.strictEqual(sent.status, 201, 'and a report by it still finds the share');
            } finally { await r.close(); }
        });

        await check('aliases-and-check-cadence: the check reads only on a connection, skips one tried in the past day, and does not retry a failed read', async () => {
            let at = Date.UTC(2026, 11, 22);
            const reads = [];
            let offline = false;
            const proxy = { fetchThrough: async (share) => { reads.push(share.id); return offline ? { offline: true } : { status: 200, type: 'text/html', body: Buffer.from('<html><h1>Hello</h1></html>') }; } };
            const probe = createProbe({ shares: { report: async () => { throw new Error('no report expected'); } }, proxy, config: { baseUrl: 'https://connect.example', shares: { sessionSecret: 'x'.repeat(32) } }, log: { warn() {} }, now: () => at });
            const share = { id: 'shr_cadence', host: 'a--b.openvibe.link', status: 'active' };
            offline = true;
            assert.strictEqual(await probe.run(share), null, 'the computer left before the read: nothing read');
            offline = false;
            at += 23 * HOUR_MS;
            assert.strictEqual(await probe.run(share), null, 'a reconnection within the day does not retry the failed read');
            assert.strictEqual(reads.length, 1, 'only the first try reached the tunnel');
            at += HOUR_MS;
            assert.strictEqual((await probe.run(share)).verdict, 'ok', 'a connection a day later reads it again');
            assert.strictEqual(reads.length, 2);
        });

        await check('the report form says what it keeps of the reporter, and no more', async () => {
            assert.match((await t.get('/report')).text, /Nothing about you is stored with the report: no account, no network address\./);
            assert.match((await t.get('/report', { as: t.network.addUser('rob_rules') })).text, /your network address is not stored with it\./);
        });

        await check('idle-retention: an address nobody uses again is forgotten an hour after its last counted try, by a timer', async () => {
            const clock = fakeTime();
            const limit = createReportLimit({ now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer });
            for (let i = 0; i < 5; i += 1) assert.strictEqual(limit.over('192.0.2.1'), false, `try ${i + 1} of 5`);
            assert.strictEqual(limit.over('192.0.2.1'), true, 'the sixth in the hour is turned away');
            clock.advance(30 * 60_000);
            assert.strictEqual(limit.over('192.0.2.1'), true, 'still turned away, and a turned-away try does not count');
            assert.strictEqual(limit.over('192.0.2.2'), false);
            assert.strictEqual(limit.size(), 2, 'both addresses are held inside the hour');
            clock.advance(30 * 60_000);
            assert.strictEqual(limit.size(), 1, 'the first address is gone an hour after its last counted try, with no try from anyone since');
            clock.advance(30 * 60_000);
            assert.strictEqual(limit.size(), 0, 'and the second an hour after its own, still with nobody using the form');
            assert.strictEqual(clock.pending(), 0, 'nothing held, no timer left');
            assert.strictEqual(limit.over('192.0.2.1'), false, 'a forgotten address starts again');
            limit.stop();
            assert.strictEqual(clock.pending(), 0, 'stop clears the timer');
        });

        await check('idle-retention: a try that fails (no share at that address) is counted, and the report keeps no address', async () => {
            const r = await boot();
            try {
                const bad = { host: 'nothing--here.openvibe.website', reason: 'phishing' };
                for (let i = 0; i < 5; i += 1) assert.strictEqual((await r.get('/report', { origin: 'https://connect.openvibe.website', form: bad })).status, 404);
                assert.strictEqual((await r.get('/report', { origin: 'https://connect.openvibe.website', form: bad })).status, 429, 'five failed tries use up the hour');
                assert.strictEqual(r.ctx.reportLimit.size(), 1, 'one address held, in memory');
                const cols = (await r.ctx.s.db.many("SELECT column_name FROM information_schema.columns WHERE table_name = 'share_reports'")).map((c) => c.column_name);
                assert.ok(cols.length > 0 && !cols.some((c) => /ip|addr/.test(c)), `the report has no column for a network address: ${cols.join(', ')}`);
            } finally { await r.close(); }
        });

        await check('the report form and the front door link the rules', async () => {
            assert.match((await t.get('/report')).text, /<a href="\/rules">the rules<\/a>/);
            assert.match((await t.get('/')).text, /<a href="\/rules">the rules and how reports are handled<\/a>/, 'signed out: its own section');
            const sam = t.network.addUser('sam_rules');
            assert.match((await t.get('/', { as: sam })).text, /<a href="\/rules">the rules<\/a>/, 'signed in: under the form');
        });

        await check('the sitemap and llms.txt list it, and it has a Markdown twin', async () => {
            assert.match((await t.get('/sitemap.xml')).text, /<loc>[^<]+\/rules<\/loc>/);
            assert.match((await t.get('/llms.txt')).text, /Rules and reports/);
            const md = await t.get('/rules.md');
            assert.strictEqual(md.status, 200);
            assert.match(md.text, /A person on OpenVibe staff reads every report/);
        });
    } finally { await t.close(); }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
