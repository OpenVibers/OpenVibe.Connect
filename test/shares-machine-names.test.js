'use strict';
// A machine's own connection (Link's job worker reaches the internet through it) is named by its machine and folded
// under "Machine connections", not listed by its address among the person's shares (the owner, 2026-12-05, on
// connect.openvibe.link: "egress--01m93v7tc82eann1x14f6w58yp.openvibe.link" said nothing).
const assert = require('assert');
const views = require('../server/views/index');
const viewer = { kind: 'user', username: 'alex', role: 'admin' };
const shares = [
    { id: 's1', host: 'agents--alex.openvibe.link', local_port: 8080, mode: 'owner', status: 'active' },
    { id: 's2', host: 'egress--01m93v7tc82eann1x14f6w58yp.openvibe.link', local_port: 35237, mode: 'owner', status: 'active', link_egress: true, node_name: 'ov-th-van-1' },
];
const html = views.yourShares({ viewer, shares, connectedIds: new Set(['s1', 's2']), form: null, domain: 'openvibe.link' });
const main = html.slice(0, html.indexOf('Machine connections'));
assert.ok(main.includes('agents--alex.openvibe.link'), 'a hand-made share is listed by its address');
assert.ok(!main.includes('egress--'), 'a machine connection is not among them');
assert.ok(html.includes('Machine connections (1)') && html.includes('<b>ov-th-van-1</b>') && html.includes('internet for its jobs'), 'it is folded below, named by its machine');
console.log('shares machine names: machine connections named by their machine and folded below: passed');
