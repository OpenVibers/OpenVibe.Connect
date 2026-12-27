'use strict';
// All data is made up; render the real home without starting any account or share service.
const assert = require('node:assert/strict');
const { home } = require('../server/views');
const viewer = { kind: 'user', username: 'fixture', role: 'member' };
const row = (id) => ({ id, host: `${id}.example.test`, status: 'active', local_port: 1234, mode: 'owner' });
const render = (opts) => home({ baseUrl: 'https://connect.example.test', ...opts });
function proof(html, number, words) {
    const list = html.match(/<ul class="sc-room-proof"[^>]*>(.*?)<\/ul>/s)?.[1];
    assert.ok(list?.includes(`>${number}</b> <span>${words}</span>`), `expected ${number} ${words}`);
}
function scoped(html) {
    assert.doesNotMatch(html, /<span>shares? (?:connected now|open)<\/span>/);
}
const stats = { connected: 3, shares: 5 };
{
    const html = render({ stats, shares: [row('not-for-guest')] });
    proof(html, 3, 'shares connected on OpenVibe now');
    proof(html, 5, 'shares open on OpenVibe');
    scoped(html);
    assert.match(html, /Share one port on your computer at its own address/);
    assert.equal((html.match(/href="\/auth\/login\?next=%2F%23new"/g) || []).length, 1, 'one sign-in CTA returning to the new-share field');
    assert.match(html, /Sign in to make a share/);
    assert.doesNotMatch(html, /No shares yet|id="cn-yours-h"|action="\/shares"|not-for-guest\.example/);
}
{
    const html = render({ viewer, stats });
    proof(html, 3, 'shares connected on OpenVibe now');
    scoped(html);
    assert.match(html, /<h2 id="cn-yours-h">Your shares<\/h2>/);
    const empty = html.match(/<section class="cn-yours"[^>]*>(.*?)<form/s)?.[1];
    assert.ok(empty?.includes('No shares yet'));
    assert.equal((empty.match(/href="#new"/g) || []).length, 1, 'the personal empty state has one Make a share button');
    assert.match(html, /<input[^>]*id="new"[^>]*name="label"/, 'the hash target is the first input, not just the form');
}
{
    const html = render({ viewer, stats, shares: [row('one'), row('two')], connectedIds: new Set(['one']) });
    proof(html, 3, 'shares connected on OpenVibe now');
    scoped(html);
    assert.match(html, /<h2 id="cn-yours-h">Your shares<\/h2>/);
    assert.match(html, /one\.example\.test/);
    assert.match(html, /two\.example\.test/);
    assert.equal((html.match(/<li class="cn-share">/g) || []).length, 2);
    assert.doesNotMatch(html, /No shares yet/);
}
{
    const html = render({ viewer, stats: { connected: 0, shares: 0 } });
    assert.doesNotMatch(html, /class="sc-room-proof"|shares? connected on OpenVibe now/);
    assert.match(html, /No shares yet/);
    const openOnly = render({ viewer, stats: { connected: 0, shares: 1 } });
    assert.doesNotMatch(openOnly, /shares? connected on OpenVibe now/);
    proof(openOnly, 1, 'share open on OpenVibe');
    proof(render({ stats: { connected: 1, shares: 1 } }), 1, 'share connected on OpenVibe now');
}
{
    const html = render({ viewer, stats, shares: [{ ...row('old'), status: 'closed' }, { ...row('machine'), link_egress: true, node_name: 'Fixture computer' }] });
    assert.match(html, /No open shares made by you/);
    assert.match(html, /Closed shares \(1\)/);
    assert.match(html, /Machine connections \(1\)/);
    assert.doesNotMatch(html, /No shares yet/);
}
console.log('home-counts: guest, another person’s connected shares, two personal shares and no connected shares passed');
