'use strict';
// Plan 111: the rules for shares and how a report is handled are public at /rules, with OpenVibe's contact and
// copyright addresses from openvibe-shared/legal. It says a person decides, the automatic check only files a report,
// the form is limited and keeps no address, and public shares are still off. The report form and the front door
// link it; the sitemap and llms.txt list it.
//   node test/report-rules.test.js
const assert = require('assert');
const legal = require('openvibe-shared/legal');
const { boot } = require('./helpers/boot');
const { check, done } = require('./helpers/check');
const { REPORT_REASONS } = require('../server/shares');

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
            assert.match(text, /five reports an hour from one address\. Your address is never stored\./);
            assert.match(text, /Public shares<\/h2>\n<p>There are none yet\./);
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
