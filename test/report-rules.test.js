'use strict';
// Plan 111: the rules for shares and how a report is handled are public at /rules, with OpenVibe's contact and
// copyright addresses from openvibe-shared/legal. It says a person decides, the automatic check only files a report
// (and a restart can bring that check sooner), the form is limited, what is kept of a reporter's network address and
// for how long, every domain a share answers on, and that public shares are still off. The report form and the front
// door link it; the sitemap and llms.txt list it, and it is indexable like every page the sitemap lists.
//   node test/report-rules.test.js
const assert = require('assert');
const legal = require('openvibe-shared/legal');
const { boot } = require('./helpers/boot');
const { check, done } = require('./helpers/check');
const { REPORT_REASONS } = require('../server/shares');
const { createReportLimit, HOUR_MS } = require('../server/http/report-limit');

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
            assert.match(text, /The form takes five reports an hour from one network address\. Connect counts them in its memory only, never in its database, and forgets the address an hour after its last report, or sooner when Connect restarts \(which also starts the count again\)\./);
            assert.match(text, /the web server's request log records your network address too, as the <a href="\/privacy">privacy policy<\/a> says; the report itself does not keep it\./);
            assert.match(text, /Public shares<\/h2>\n<p>There are none yet\./);
        });

        await check('a sitemap page is indexable: /rules is not noindex', async () => {
            const r = await t.get('/rules');
            assert.match(r.text, /<meta name="robots" content="index, follow"/);
            assert.doesNotMatch(r.text, /noindex/);
            assert.doesNotMatch((await t.get('/robots.txt')).text, /Disallow: \/rules/);
        });

        await check('it names every domain a share answers on, and that a restart can bring the check sooner', async () => {
            const text = (await t.get('/rules')).text;
            // The test server's shares answer on openvibe.website and openvibe.link (CONNECT_SHARE_DOMAINS' default).
            assert.ok(text.includes("with the share's address (it ends in .openvibe.website or .openvibe.link; a share answers at each of these)"), 'both share domains');
            const made = await t.makeShare(t.network.addUser('ria_rules'), { label: 'shop', port: 3000 });
            const other = made.share.host.replace(/\.openvibe\.website$/, '.openvibe.link');
            assert.notStrictEqual(other, made.share.host);
            const sent = await t.get('/report', { origin: 'https://connect.openvibe.website', form: { host: other, reason: 'phishing' } });
            assert.strictEqual(sent.status, 201, 'a report by the other domain\'s address finds the share');
            assert.match(text, /at most once a day for each share\. That count is kept in memory, so after Connect restarts a share can be read again sooner\./);
        });

        await check('the report form says what it keeps of the reporter, and no more', async () => {
            assert.match((await t.get('/report')).text, /Nothing about you is stored with the report: no account, no network address\./);
            assert.match((await t.get('/report', { as: t.network.addUser('rob_rules') })).text, /your network address is not stored with it\./);
        });

        await check('the form\'s limit forgets an address an hour after its last report, as /rules says', async () => {
            let at = 1_000_000;
            const limit = createReportLimit({ now: () => at });
            for (let i = 0; i < 5; i += 1) assert.strictEqual(limit.over('192.0.2.1'), false, `report ${i + 1} of 5`);
            assert.strictEqual(limit.over('192.0.2.1'), true, 'the sixth in the hour is refused');
            at += 30 * 60_000;
            assert.strictEqual(limit.over('192.0.2.2'), false);
            assert.strictEqual(limit.size(), 2, 'both addresses are held inside the hour');
            at += 30 * 60_000 + 1;
            assert.strictEqual(limit.size(), 1, 'the first address is gone an hour after its last report, with no new report from it');
            assert.strictEqual(limit.over('192.0.2.1'), false, 'and may report again');
            at += HOUR_MS + 1;
            assert.strictEqual(limit.size(), 0, 'nothing is held an hour after the last report');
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
