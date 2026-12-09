'use strict';
// A share's own page (server/views/index.js sharePage; plan 8.3, the Link family): an open share shows its address with
// Copy and Share (the network's Share sheet, with its QR code and people to send it to); a closed one shows neither.
//   node test/share-page-actions.test.js
const assert = require('assert');
const views = require('../server/views');

const base = {
    id: 'shr_01ABC', host: 'agents--sam.openvibe.link', url: 'https://agents--sam.openvibe.link', status: 'active', mode: 'owner',
    named: [], local_port: 8080, requests: 3, bytes_in: 10, bytes_out: 20, key_prefix: 'ovc_ab', created_at: new Date().toISOString(),
};
const open = views.sharePage({ share: base, connected: true, baseUrl: 'https://connect.openvibe.link', visits: [], requests: [] });
assert.match(open, /<div class="cn-share-actions"><code id="cn-addr">https:\/\/agents--sam\.openvibe\.link<\/code>/, 'the address');
assert.match(open, /data-ovk-copy="#cn-addr"/, 'Copy');
assert.match(open, /href="https:\/\/agents--sam\.openvibe\.link" data-ovk-share="agents--sam\.openvibe\.link"/, 'Share, with its QR code in the sheet');
const closed = views.sharePage({ share: { ...base, status: 'closed' }, connected: false, baseUrl: 'https://connect.openvibe.link', visits: [], requests: [] });
assert.ok(!closed.includes('cn-share-actions'), 'a closed share offers neither');
console.log('share-page-actions: an open share has its address, Copy and Share');
