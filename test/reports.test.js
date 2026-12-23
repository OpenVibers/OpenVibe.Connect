'use strict';
// The abuse gate, v0 (CON-9): anyone reports a share by its address (from this site only, five an hour per address,
// no address stored); staff read the open reports and close a share, which disconnects its computer and makes the
// address say it was closed after a report; a report can be dismissed. Nobody else sees the queue. A reporter's
// account goes with them on erasure, and the report stays. Staff reopen a decision when someone writes in (plan 111).
//   node test/reports.test.js
const assert = require('assert');
const { boot, startLocalApp } = require('./helpers/boot');
const { check, done } = require('./helpers/check');

const SAME = { origin: 'https://connect.openvibe.website' };

(async () => {
    const t = await boot();
    const app = await startLocalApp();
    const sam = t.network.addUser('sam_rpt');
    const rita = t.network.addUser('rita_rpt');
    const staff = t.network.addUser('staff_rpt', { role: 'admin' });
    try {
        const made = await t.makeShare(sam, { label: 'shop', port: app.port });
        const c = t.client({ key: made.key, port: app.port });
        await c.ready();

        await check('anyone reports a share by its address; the form takes the whole URL too', async () => {
            const form = await t.get(`/report?host=${made.share.host}`);
            assert.equal(form.status, 200);
            assert.ok(form.text.includes(`value="${made.share.host}"`));
            assert.match(form.text, /name="reason" value="phishing"/);
            const sent = await t.get('/report', { ...SAME, form: { host: `https://${made.share.host}/login`, reason: 'phishing', details: 'It asks for a bank password.' } });
            assert.equal(sent.status, 201, sent.text);
            assert.match(sent.text, /The report is in/);
            const signed = await t.get('/report', { ...SAME, as: rita, form: { host: made.share.host, reason: 'abuse' } });
            assert.equal(signed.status, 201);
        });

        await check('a report needs a share that exists, a reason, and this site', async () => {
            assert.equal((await t.get('/report', { ...SAME, form: { host: 'nope--nobody.openvibe.website', reason: 'other' } })).status, 404);
            assert.equal((await t.get('/report', { ...SAME, form: { host: made.share.host, reason: 'because' } })).status, 422);
            assert.equal((await t.get('/report', { origin: 'https://evil.example', form: { host: made.share.host, reason: 'other' } })).status, 403);
        });

        await check('only staff see the queue', async () => {
            assert.equal((await t.get('/admin/reports', { as: rita })).status, 404);
            assert.equal((await t.get('/admin/reports')).status, 303, 'signed out: sign in');
            const q = await t.get('/admin/reports', { as: staff });
            assert.equal(q.status, 200);
            assert.ok(q.text.includes(made.share.host));
            assert.match(q.text, /It asks for a bank password\./);
            assert.match(q.text, /2 reports/);
        });

        let ids = [];
        await check('a report can be dismissed; closing the share settles the rest, disconnects it and the address says why', async () => {
            const rows = await t.ctx.s.db.many("SELECT id, reason FROM share_reports WHERE share_id = $1 ORDER BY created_at", [made.share.id]);
            ids = rows.map((r) => r.id);
            assert.equal((await t.get(`/admin/reports/${ids[1]}/dismiss`, { ...SAME, as: staff, form: {}, method: 'POST' })).status, 303);
            assert.equal((await t.get(`/admin/reports/${ids[0]}/close`, { ...SAME, as: rita, form: {}, method: 'POST' })).status, 404, 'not staff');
            const closed = await t.get(`/admin/reports/${ids[0]}/close`, { ...SAME, as: staff, form: {}, method: 'POST' });
            assert.equal(closed.status, 303);
            assert.match(closed.headers.get('location'), /done=close/);
            const states = (await t.ctx.s.db.many('SELECT status FROM share_reports WHERE share_id = $1 ORDER BY created_at', [made.share.id])).map((r) => r.status);
            assert.deepStrictEqual(states, ['closed_share', 'dismissed']);
            const row = (await t.get(`/api/v1/shares/${made.share.id}`, { as: sam })).json().share;
            assert.deepStrictEqual([row.status, row.closed_reason], ['revoked', 'report']);
            await new Promise((r) => setTimeout(r, 100));
            assert.equal(t.ctx.tunnels.isConnected(made.share.id), false, 'its computer is let go');
            const page = await t.share(made.share.host, '/', { headers: { accept: 'text/html' } });
            assert.equal(page.status, 410);
            assert.match(page.text, /closed shop--sam-rpt\.openvibe\.website after a report|after a report/);
            assert.match((await t.get('/admin/reports', { as: staff })).text, /No open reports\./);
        });

        await check('staff reopen a decision from the queue; a reopened close is overturned only when every report on it is dismissed', async () => {
            const post = (id, action, opts = {}) => t.get(`/admin/reports/${id}/${action}`, { ...SAME, as: staff, form: {}, method: 'POST', ...opts });
            const states = async () => (await t.ctx.s.db.many('SELECT status FROM share_reports WHERE share_id = $1 ORDER BY created_at', [made.share.id])).map((r) => r.status);
            const shareRow = async () => (await t.get(`/api/v1/shares/${made.share.id}`, { as: sam })).json().share;
            const q = await t.get('/admin/reports', { as: staff });
            assert.match(q.text, /Decided lately/);
            assert.ok(q.text.includes(`action="/admin/reports/${ids[0]}/reopen"`) && q.text.includes(`action="/admin/reports/${ids[1]}/reopen"`));
            assert.match(q.text, /Share closed/);
            assert.match(q.text, /Dismissed/);
            assert.equal((await post(ids[1], 'reopen', { as: rita })).status, 404, 'not staff');
            assert.equal((await post(ids[1], 'reopen', { origin: 'https://evil.example' })).status, 403, 'not from this site');
            assert.deepStrictEqual(await states(), ['closed_share', 'dismissed'], 'nothing changed yet');

            const back = await post(ids[1], 'reopen');
            assert.equal(back.status, 303);
            assert.match(back.headers.get('location'), /done=reopen/);
            assert.deepStrictEqual(await states(), ['closed_share', 'open']);
            assert.equal((await post(ids[1], 'reopen')).status, 409, 'open already');
            // Dismissing it again leaves the close standing.
            await post(ids[1], 'dismiss');
            assert.deepStrictEqual([(await shareRow()).status, (await shareRow()).closed_reason], ['revoked', 'report']);

            assert.equal((await post(ids[0], 'reopen')).status, 303);
            assert.deepStrictEqual(await states(), ['open', 'dismissed']);
            const queue = await t.get('/admin/reports?done=reopen', { as: staff });
            assert.match(queue.text, /Reopened\. It is back in the list\./);
            assert.ok(queue.text.includes(`action="/admin/reports/${ids[0]}/close"`) && /Keep it closed/.test(queue.text), 'staff can uphold it');
            let row = await shareRow();
            assert.deepStrictEqual([row.status, row.closed_reason], ['revoked', 'report'], 'still closed, and says why, while staff look again');
            assert.match((await t.share(made.share.host, '/', { headers: { accept: 'text/html' } })).text, /after a report/);

            assert.equal((await post(ids[0], 'dismiss')).status, 303);
            row = await shareRow();
            assert.deepStrictEqual([row.status, row.closed_reason], ['revoked', null], 'overturned: closed, no longer blamed on a report');
            const page = await t.share(made.share.host, '/', { headers: { accept: 'text/html' } });
            assert.equal(page.status, 410);
            assert.doesNotMatch(page.text, /after a report/);
            assert.equal(t.ctx.tunnels.isConnected(made.share.id), false, 'reopening never lets the computer back in');
        });

        await check('a share closed after a report stays closed: its owner cannot make it again until staff overturn the close', async () => {
            const post = (id, action) => t.get(`/admin/reports/${id}/${action}`, { ...SAME, as: staff, form: {}, method: 'POST' });
            const cafe = await t.makeShare(sam, { label: 'cafe', port: app.port });
            const { id } = await t.ctx.shares.report({ host: cafe.share.host, reason: 'phishing' });
            assert.equal((await post(id, 'close')).status, 303);
            const again = await t.get('/api/v1/shares', { as: sam, json: { label: 'cafe', port: app.port } });
            assert.equal(again.status, 409, again.text);
            assert.equal(again.json().code, 'share.closed_after_report');
            assert.match((await t.share(cafe.share.host, '/', { headers: { accept: 'text/html' } })).text, /after a report/, 'the address still says why');
            // Reopened and looked at again: still closed while it is open, then overturned, and the owner may make it again.
            assert.equal((await post(id, 'reopen')).status, 303);
            assert.equal((await t.get('/api/v1/shares', { as: sam, json: { label: 'cafe', port: app.port } })).status, 409, 'not while staff look again');
            assert.equal((await post(id, 'dismiss')).status, 303);
            const made = await t.get('/api/v1/shares', { as: sam, json: { label: 'cafe', port: app.port } });
            assert.equal(made.status, 201, made.text);
            assert.notEqual(made.json().share.id, cafe.share.id);
            // A share its owner closed is theirs to make again, as before.
            const own = await t.makeShare(sam, { label: 'own', port: app.port });
            assert.equal((await t.get(`/api/v1/shares/${own.share.id}`, { as: sam, method: 'DELETE' })).status, 200);
            assert.equal((await t.get('/api/v1/shares', { as: sam, json: { label: 'own', port: app.port } })).status, 201);
        });

        await check('a close from a stale queue settles the report it acts on, so it can be reopened and a later dismissal leaves it standing', async () => {
            const post = (id, action) => t.get(`/admin/reports/${id}/${action}`, { ...SAME, as: staff, form: {}, method: 'POST' });
            const deli = await t.makeShare(sam, { label: 'deli', port: app.port });
            const { id } = await t.ctx.shares.report({ host: deli.share.host, reason: 'phishing' });
            // One member of staff dismisses it; another, on the page loaded before, closes the share.
            assert.equal((await post(id, 'dismiss')).status, 303);
            assert.equal((await post(id, 'close')).status, 303);
            assert.deepStrictEqual([(await t.ctx.shares.get(deli.share.id)).status, (await t.ctx.shares.get(deli.share.id)).closed_reason], ['revoked', 'report']);
            assert.equal((await t.ctx.s.db.one('SELECT status FROM share_reports WHERE id = $1', [id])).status, 'closed_share', 'the close is on record');
            assert.ok((await t.get('/admin/reports', { as: staff })).text.includes(`action="/admin/reports/${id}/reopen"`), 'and can be reopened');
            // Someone reports the closed address again; dismissing that one does not undo the close.
            const later = await t.ctx.shares.report({ host: deli.share.host, reason: 'other' });
            assert.equal((await post(later.id, 'dismiss')).status, 303);
            assert.equal((await t.ctx.shares.get(deli.share.id)).closed_reason, 'report');
            assert.match((await t.share(deli.share.host, '/', { headers: { accept: 'text/html' } })).text, /after a report/);
        });

        await check('an overturned close looked at again can be upheld: the close then stands, and a stale "Keep it closed" is not lost', async () => {
            const post = (id, action, opts = {}) => t.get(`/admin/reports/${id}/${action}`, { ...SAME, as: staff, form: {}, method: 'POST', ...opts });
            const bar = await t.makeShare(sam, { label: 'bar', port: app.port });
            const { id } = await t.ctx.shares.report({ host: bar.share.host, reason: 'phishing' });
            const reason = async () => (await t.ctx.shares.get(bar.share.id)).closed_reason;
            const remake = () => t.get('/api/v1/shares', { as: sam, json: { label: 'bar', port: app.port } });
            assert.equal((await post(id, 'close')).status, 303);
            assert.equal((await post(id, 'reopen')).status, 303);
            // Signed out, nothing moves: the sign-in page, and the report stays where it is.
            const out = await t.get(`/admin/reports/${id}/dismiss`, { ...SAME, form: {}, method: 'POST' });
            assert.equal(out.status, 303);
            assert.doesNotMatch(out.headers.get('location'), /done=/);
            assert.equal((await t.ctx.s.db.one('SELECT status FROM share_reports WHERE id = $1', [id])).status, 'open');
            // A page loaded while it was open: one member of staff dismisses it (overturned), another keeps it closed.
            assert.equal((await post(id, 'dismiss')).status, 303);
            assert.equal(await reason(), null);
            assert.equal((await post(id, 'close')).status, 303);
            assert.equal((await t.ctx.s.db.one('SELECT status FROM share_reports WHERE id = $1', [id])).status, 'closed_share');
            assert.equal(await reason(), 'report', 'the close on record is the close in force');
            assert.equal((await remake()).status, 409, 'its owner cannot make it again');
            assert.match((await t.share(bar.share.host, '/', { headers: { accept: 'text/html' } })).text, /after a report/, 'the address says why again');
            // Overturned, then someone writes in again: the reopened report can be upheld from the queue.
            assert.equal((await post(id, 'reopen')).status, 303);
            assert.equal((await post(id, 'dismiss')).status, 303);
            assert.equal(await reason(), null);
            assert.equal((await post(id, 'reopen')).status, 303);
            const queue = (await t.get('/admin/reports', { as: staff })).text;
            assert.ok(queue.includes(`action="/admin/reports/${id}/close"`), 'staff can keep it closed');
            assert.equal((await post(id, 'close')).status, 303);
            assert.equal(await reason(), 'report');
            assert.equal((await remake()).status, 409);
        });

        await check('a decided row wraps on a phone: every part of its head may break, a 60-letter username too', async () => {
            const css = require('fs').readFileSync(require('path').join(__dirname, '..', 'public', 'css', 'connect.css'), 'utf8');
            const wraps = (tag) => [...css.matchAll(/([^{}]+)\{([^}]*)\}/g)]
                .some(([, sel, body]) => sel.split(',').map((x) => x.trim()).includes(`.cn-report-head ${tag}`) && /overflow-wrap:\s*anywhere/.test(body));
            const handle = 'u'.repeat(60);
            const html = require('../server/views').reportsAdmin({
                reports: [{ id: 'rpt_a', host: `a--${handle}.openvibe.link`, owner_username: handle, mode: 'owner', share_status: 'revoked', reason: 'phishing', created_at: new Date() }],
                decided: [{ id: 'rpt_b', host: `a--${handle}.openvibe.link`, owner_username: handle, status: 'closed_share', reason: 'phishing', handled_at: new Date() }],
            });
            const heads = [...html.matchAll(/<div class="cn-report-head">([\s\S]*?)<\/div>/g)].map((m) => m[1]);
            assert.equal(heads.length, 2);
            for (const head of heads) {
                for (const [, tag] of head.matchAll(/<([a-z]+)[\s>]/g)) assert.ok(wraps(tag), `.cn-report-head ${tag} wraps`);
            }
        });

        await check('each decision is kept: who decided, when, and each reopen; a reopen no longer wipes out who decided before', async () => {
            const lee = t.network.addUser('lee_rpt', { role: 'admin' });
            const post = (id, action, as = staff) => t.get(`/admin/reports/${id}/${action}`, { ...SAME, as, form: {}, method: 'POST' });
            const pub = await t.makeShare(sam, { label: 'pub', port: app.port });
            const one = (await t.ctx.shares.report({ host: pub.share.host, reason: 'phishing' })).id;
            const two = (await t.ctx.shares.report({ host: pub.share.host, reason: 'abuse' })).id;
            const story = async (id) => (await t.ctx.s.db.many('SELECT action, decided_by, decided_name, decided_at FROM share_report_decisions WHERE report_id = $1 ORDER BY decided_at, id', [id]));
            const said = async (id) => (await story(id)).map((d) => `${d.action}:${d.decided_name}`);
            assert.deepStrictEqual(await said(one), [], 'nothing decided yet');

            assert.equal((await post(one, 'dismiss')).status, 303);
            assert.equal((await post(one, 'reopen', lee)).status, 303);
            assert.equal((await post(one, 'close')).status, 303);
            assert.equal((await post(two, 'reopen', lee)).status, 303);
            assert.deepStrictEqual(await said(one), ['dismissed:staff_rpt', 'reopened:lee_rpt', 'closed_share:staff_rpt', 'reopened:lee_rpt']);
            assert.deepStrictEqual(await said(two), ['closed_share:staff_rpt', 'reopened:lee_rpt'], 'a close and its reopen reach every report it settled');
            const rows = await story(one);
            assert.deepStrictEqual(rows.map((d) => d.decided_by), [staff.subject, lee.subject, staff.subject, lee.subject]);
            assert.ok(rows.every((d) => d.decided_at instanceof Date || !Number.isNaN(Date.parse(d.decided_at))), 'each has its time');
            const open = await t.ctx.s.db.one('SELECT status, handled_by, handled_at FROM share_reports WHERE id = $1', [one]);
            assert.deepStrictEqual([open.status, open.handled_by, open.handled_at], ['open', null, null], 'the decision in force is emptied; the history keeps it');

            const queue = (await t.get('/admin/reports', { as: staff })).text;
            const item = queue.slice(queue.indexOf(`action="/admin/reports/${one}/dismiss"`) - 3000, queue.indexOf(`action="/admin/reports/${one}/dismiss"`));
            assert.match(item, /<b>Dismissed<\/b> by @staff_rpt · [^<]+<\/li><li><b>Reopened<\/b> by @lee_rpt/, 'a reopened report shows who decided it before');
            assert.match(item, /<b>Share closed<\/b> by @staff_rpt/);

            // The same click twice, or two members of staff at once: one decision, one row.
            const both = await Promise.all([post(one, 'dismiss'), post(one, 'dismiss', lee)]);
            assert.deepStrictEqual(both.map((x) => x.status), [303, 303]);
            assert.equal((await said(one)).filter((x) => x.startsWith('dismissed')).length, 2, 'the first dismissal and one more');
            const again = await Promise.all([post(one, 'reopen'), post(one, 'reopen', lee)]);
            assert.deepStrictEqual(again.map((x) => x.status).sort(), [303, 409]);
            assert.equal((await said(one)).filter((x) => x.startsWith('reopened')).length, 3);
            // A refused try leaves no row.
            const before = (await story(one)).length;
            assert.equal((await post(one, 'reopen', rita)).status, 404);
            assert.equal((await t.get(`/admin/reports/${one}/dismiss`, { origin: 'https://evil.example', as: staff, form: {}, method: 'POST' })).status, 403);
            assert.equal((await story(one)).length, before);
        });

        await check('reports decided before the history existed start it with their decision in force', async () => {
            const db = t.ctx.s.db;
            const inn = await t.makeShare(sam, { label: 'inn', port: app.port });
            const { id } = await t.ctx.shares.report({ host: inn.share.host, reason: 'other' });
            // As the release before this one left it: decided, with no history row.
            await db.exec("UPDATE share_reports SET status = 'dismissed', handled_by = $2, handled_at = now() - interval '3 days' WHERE id = $1", [id, staff.subject]);
            const sql = require('fs').readFileSync(require('path').join(__dirname, '..', 'migrations', '0023_report_decisions.sql'), 'utf8');
            // Replayed as the role that migrates, as at boot: the service's own role may not change the schema.
            await t.asOwner(async (owner) => { await owner.exec(sql); await owner.exec(sql); });
            const rows = await db.many('SELECT action, decided_by, decided_name, decided_at FROM share_report_decisions WHERE report_id = $1', [id]);
            assert.deepStrictEqual(rows.map((d) => [d.action, d.decided_by, d.decided_name]), [['dismissed', staff.subject, null]], 'one row, once');
            assert.ok(Date.now() - new Date(rows[0].decided_at).getTime() > 2 * 86400000, 'at the time it was decided');
            const html = (await t.get('/admin/reports', { as: staff })).text;
            assert.match(html, /<b>Dismissed<\/b> by staff · 3 days ago/);
        });

        await check('a member of staff\'s account goes with them; their decisions stay in the history', async () => {
            const ad = require('../server/identity/account-data').create({ db: t.ctx.s.db, log: { log() {}, warn() {}, error() {} } });
            const kim = t.network.addUser('kim_rpt', { role: 'admin' });
            const den = await t.makeShare(rita, { label: 'den', port: app.port });
            const { id } = await t.ctx.shares.report({ host: den.share.host, reason: 'other' });
            assert.equal((await t.get(`/admin/reports/${id}/dismiss`, { ...SAME, as: kim, form: {}, method: 'POST' })).status, 303);
            const part = await ad.exportPart(kim.subject);
            const file = part.files.find((f) => f.name === 'report-decisions.json');
            assert.ok(file, JSON.stringify(part.files.map((f) => f.name)));
            assert.deepStrictEqual(file.content.map((d) => [d.report_id, d.action]), [[id, 'dismissed']]);
            assert.ok(!JSON.stringify(file.content).includes(kim.subject));
            await ad.erase([kim.subject]);
            const rows = await t.ctx.s.db.many('SELECT action, decided_by, decided_name FROM share_report_decisions WHERE report_id = $1', [id]);
            assert.deepStrictEqual(rows.map((d) => [d.action, d.decided_by, d.decided_name]), [['dismissed', null, null]]);
            // The decision in force names them too: it goes, or the history row is theirs again by its report and time.
            const report = await t.ctx.s.db.one('SELECT status, handled_by, handled_at FROM share_reports WHERE id = $1', [id]);
            assert.deepStrictEqual([report.status, report.handled_by], ['dismissed', null], 'the report keeps its decision, not who made it');
            assert.ok(report.handled_at, 'and when');
            assert.equal(Number(await t.ctx.s.db.value('SELECT count(*)::int FROM share_reports WHERE handled_by = $1', [kim.subject])), 0);
        });

        await check('a decision the release before this one made, with no history row, is kept when it is reopened or overruled', async () => {
            const db = t.ctx.s.db;
            const ann = t.network.addUser('ann_rpt', { role: 'admin' });
            const post = (id, action) => t.get(`/admin/reports/${id}/${action}`, { ...SAME, as: ann, form: {}, method: 'POST' });
            const story = async (id) => (await db.many('SELECT action, decided_by, decided_name FROM share_report_decisions WHERE report_id = $1 ORDER BY decided_at, id', [id]))
                .map((d) => `${d.action}:${d.decided_by === staff.subject ? 'staff' : d.decided_by === ann.subject ? 'ann' : d.decided_by}:${d.decided_name}`);
            const den = await t.makeShare(sam, { label: 'yard', port: app.port });
            const a = (await t.ctx.shares.report({ host: den.share.host, reason: 'other' })).id;
            const b = (await t.ctx.shares.report({ host: den.share.host, reason: 'abuse' })).id;
            // The release before this one (origin/main) runs on the expanded schema: its dismissal writes no history row.
            await db.exec("UPDATE share_reports SET status = 'dismissed', handled_by = $2, handled_at = now() WHERE id = $1 AND status = 'open'", [a, staff.subject]);
            assert.equal((await post(a, 'reopen')).status, 303);
            assert.deepStrictEqual(await story(a), ['dismissed:staff:null', 'reopened:ann:ann_rpt'], 'who dismissed it is not lost on reopen');
            // Its close, then a close from this release's stale queue on the other report: both kept, each once.
            await db.exec("UPDATE share_reports SET status = 'dismissed', handled_by = $2, handled_at = now() WHERE id = $1 AND status = 'open'", [b, staff.subject]);
            assert.equal((await post(b, 'close')).status, 303);
            assert.deepStrictEqual(await story(b), ['dismissed:staff:null', 'closed_share:ann:ann_rpt'], 'a close over its dismissal keeps the dismissal');
            assert.equal((await post(b, 'reopen')).status, 303);
            assert.deepStrictEqual(await story(b), ['dismissed:staff:null', 'closed_share:ann:ann_rpt', 'reopened:ann:ann_rpt'], 'a decision this release made is not written twice');
        });

        await check('the account goes with the reporter; the report stays', async () => {
            const { TABLES } = require('../server/identity/account-data');
            const map = TABLES.find((x) => x.table === 'share_reports');
            assert.ok(map && map.subject === 'reporter_subject');
            assert.deepStrictEqual(map.erase, { anonymize: {} });
            assert.ok(!map.columns.includes('reporter_subject'));
        });

        await check('five reports an hour per address, then a polite no', async () => {
            const other = await t.makeShare(rita, { label: 'blog', port: app.port });
            let last;
            for (let i = 0; i < 6; i++) last = await t.get('/report', { ...SAME, form: { host: other.share.host, reason: 'other' } });
            assert.equal(last.status, 429);
        });
    } finally { await t.close(); await app.close(); }
    done();
})();
