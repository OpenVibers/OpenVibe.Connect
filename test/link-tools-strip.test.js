'use strict';
/**
 * Link's tools on Connect's pages (plan 286, the Link family 12-05): the front door, for a guest and for a person, and a
 * share's own page draw one row of Link's tools, Shares marked, with the real addresses of the tools that live on
 * openvibe.link (the machines hub, pairing, and the Send, Browse and Install cards of Link's home page). A share served
 * by one of the owner's computers opens that computer's card from Machines. Jobs and automations have no page of their
 * own yet, so they are not listed.
 *   node test/link-tools-strip.test.js
 */
const assert = require('assert');
const { boot } = require('./helpers/boot');
const { check, done } = require('./helpers/check');
const views = require('../server/views');

const WANT = [
    ['https://openvibe.link/machines', 'Your machines', 'Machines'],
    ['/', 'Your shares', 'Shares'],
    ['https://openvibe.link/#send', 'Send a file', 'Send'],
    ['https://openvibe.link/pair', 'Pair a computer', 'Pair'],
    ['https://openvibe.link/#browsing', 'Browse through a machine', 'Browse'],
    ['https://openvibe.link/#install', 'Install Link', 'Install'],
];

/** The strip's links as [href, label, short, current], or null when the page has no strip. */
function strip(html) {
    const m = html.match(/<nav class="cn-tools" aria-label="Link tools">([\s\S]*?)<\/nav>/);
    if (!m) return null;
    return [...m[1].matchAll(/<a class="cn-tools-a[^"]*" href="([^"]*)" title="[^"]*"(?: aria-current="([^"]*)")?>[\s\S]*?<span class="cn-tools-l">([^<]*)<\/span><span class="cn-tools-s">([^<]*)<\/span><\/a>/g)]
        .map(([, href, current, label, short]) => [href, label, short, current || null]);
}
const hrefs = (links) => links.map(([h, l, s]) => [h, l, s]);

(async () => {
    const t = await boot();
    const kim = t.network.addUser('kim');

    await check('a guest sees Link\'s tools on the front door, Shares as this page', async () => {
        const r = await t.get('/');
        assert.strictEqual(r.status, 200);
        const links = strip(r.text);
        assert.ok(links, 'the front door has the strip');
        assert.deepStrictEqual(hrefs(links), WANT);
        assert.deepStrictEqual(links.filter((l) => l[3]).map((l) => [l[1], l[3]]), [['Your shares', 'page']], 'only Shares is marked');
    });

    await check('signed in: the strip sits above your shares', async () => {
        const r = await t.get('/', { as: kim });
        const links = strip(r.text);
        assert.ok(links, 'the front door has the strip');
        assert.deepStrictEqual(hrefs(links), WANT);
        assert.ok(r.text.indexOf('aria-label="Link tools"') < r.text.indexOf('id="cn-yours-h"'), 'before Your shares');
    });

    await check('a share\'s page has the strip, and Machines opens the computer that serves it', async () => {
        const base = {
            id: 'shr_01ABC', host: 'agents--sam.openvibe.link', url: 'https://agents--sam.openvibe.link', status: 'active', mode: 'owner',
            named: [], local_port: 8080, requests: 0, bytes_in: 0, bytes_out: 0, key_prefix: 'ovc_ab', created_at: new Date().toISOString(),
        };
        const own = strip(views.sharePage({ share: base, connected: false, baseUrl: 'https://connect.openvibe.link' }));
        assert.ok(own, 'the share page has the strip');
        assert.deepStrictEqual(hrefs(own), WANT);
        assert.deepStrictEqual(own.filter((l) => l[3]).map((l) => [l[1], l[3]]), [['Your shares', 'true']], 'Shares is the section, not this page');
        const served = strip(views.sharePage({ share: { ...base, node: { id: 'dev_01XYZ', name: 'attic-pc' } }, connected: true, baseUrl: 'https://connect.openvibe.link' }));
        assert.strictEqual(served[0][0], 'https://openvibe.link/machines#machine-dev_01XYZ');
        const odd = strip(views.sharePage({ share: { ...base, node: { id: 'x"><b>', name: 'attic-pc' } }, connected: true, baseUrl: 'https://connect.openvibe.link' }));
        assert.strictEqual(odd[0][0], 'https://openvibe.link/machines', 'an id that is not a machine id is left off');
    });

    await check('no tool without a page of its own: no jobs, no automations', async () => {
        const html = views.linkTools();
        assert.ok(!/jobs|automation/i.test(html));
        for (const t of views.LINK_TOOLS) assert.ok(t.href === '/' || t.href.startsWith('https://openvibe.link/'), `${t.id} goes to Connect or openvibe.link`);
    });

    await t.close();
    done();
})();
