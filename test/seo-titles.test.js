'use strict';
// M6-1: the front door's searched title fits 60 with the brand suffix, every
// description variant is one complete text of at most 160, and the home page
// carries WebSite JSON-LD with that same description.
const assert = require('assert');
const express = require('express');
const { layout } = require('../server/render/layout');
const { createPageRoutes } = require('../server/http/pages');

const meta = (html, attr) => {
    const m = html.match(new RegExp(`<meta (?:name|property)="${attr}" content="([^"]*)"`));
    return m ? m[1] : null;
};
const titleOf = (html) => (html.match(/<title>([^<]*)<\/title>/) || [])[1];

const home = layout({ body: '<p>x</p>', path: '/', index: true });
assert.strictEqual(titleOf(home), 'OpenVibe Connect · Your computer, on the web, privately', 'default title is the suffix-fit form');
const desc = meta(home, 'description');
assert.ok(desc && desc.length <= 160, `default description fits 160 (${desc && desc.length})`);
assert.strictEqual(meta(home, 'og:description'), desc, 'og:description matches');
assert.strictEqual(meta(home, 'twitter:description'), desc, 'twitter:description matches');
assert.ok(desc.includes('behind OpenVibe sign-in'), 'description says what Connect is');

const share = layout({ title: 'Make a share', body: '<p>x</p>', path: '/' });
assert.strictEqual(titleOf(share), 'Make a share · OpenVibe Connect', 'page title carries the brand suffix');

const long = layout({ title: 'a'.repeat(50), body: '<p>x</p>', path: '/' });
assert.ok(!titleOf(long).includes(' · OpenVibe Connect'), 'long title drops the suffix instead of clipping');
assert.ok(titleOf(long).length <= 60, 'long title still fits 60');

(async () => {
    const app = express();
    app.use((req, res, next) => { req.viewer = null; next(); });
    app.use(createPageRoutes({
        config: { baseUrl: 'https://connect.openvibe.website', shares: { domain: 'openvibe.website' } },
        shares: { list: async () => [] },
        tunnels: { status: () => ({ connected: 0 }), isConnected: () => false },
        gate: {},
        proxy: { inspector: { list: () => [] } },
        s: { db: { value: async () => 0 } },
    }));
    const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    const port = server.address().port;
    try {
        const res = await fetch(`http://127.0.0.1:${port}/`, { agent: false });
        assert.strictEqual(res.status, 200, 'home serves');
        const html = await res.text();
        assert.strictEqual(titleOf(html), 'OpenVibe Connect · Your computer, on the web, privately', 'served home title');
        const served = meta(html, 'description');
        assert.ok(served && served.length <= 160, `served home description fits 160 (${served && served.length})`);
        assert.strictEqual(meta(html, 'og:description'), served, 'served og:description matches');
        const ld = html.match(/<script type="application\/ld\+json">(.*?)<\/script>/s);
        assert.ok(ld && ld[1].includes('"WebSite"'), 'home carries WebSite JSON-LD');
        assert.ok(ld[1].includes(served.replace(/"/g, '\\"')), 'JSON-LD description matches the meta description');
    } finally {
        server.close();
    }
    console.log('seo-titles: ok');
})().catch((err) => { console.error(err); process.exit(1); });
