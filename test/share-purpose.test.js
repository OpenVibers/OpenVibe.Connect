'use strict';
/**
 * What a share is for (plan 286, the Link family 12-05: "opaque share labels"): the owner writes it on the form that
 * makes the share and changes or clears it on the share's page; it shows in their list and on that page, and a visitor
 * who was let in reads it on the waiting page. Someone who was not let in never sees it.
 *   node test/share-purpose.test.js
 */
const assert = require('assert');
const net = require('net');
const { boot } = require('./helpers/boot');
const { check, done } = require('./helpers/check');

(async () => {
    const t = await boot();
    const kim = t.network.addUser('kim');
    const sam = t.network.addUser('sam');
    const lee = t.network.addUser('lee');
    let share;

    await check('the form asks what it is for, and the share keeps it as one tidy line', async () => {
        const home = await t.get('/', { as: kim });
        assert.match(home.text, /<input name="note" maxlength="200"/, 'the make-a-share form has the field');
        const r = await t.get('/shares', { as: kim, form: { label: 'portal', port: '8790', mode: 'named', named: 'sam', note: '  My agent portal,\n  for Sam to try  ' } });
        assert.strictEqual(r.status, 201, r.text.slice(0, 300));
        share = (await t.get('/api/v1/shares', { as: kim })).json().shares[0];
        assert.strictEqual(share.note, 'My agent portal, for Sam to try');
        assert.match(r.text, /<p class="cn-for">My agent portal, for Sam to try<\/p>/, 'its page says what it is for');
    });

    await check('the owner\'s list says what each share is for', async () => {
        const home = await t.get('/', { as: kim });
        assert.match(home.text, /<b>portal--kim\.[^<]+<\/b><span class="cn-share-for">My agent portal, for Sam to try<\/span>/);
    });

    await check('a visitor who was let in reads it on the waiting page; one who was not never sees it', async () => {
        const e = await t.enter(sam, share, '/');
        assert.strictEqual(e.status, 303);
        const page = await t.share(share.host, '/', { cookie: e.cookie, headers: { accept: 'text/html' } });
        assert.strictEqual(page.status, 503);
        assert.match(page.text, /<p class="for">What it is for: “My agent portal, for Sam to try”<\/p>/);
        assert.strictEqual(page.headers['cache-control'], 'no-store', 'the waiting page is never kept by a cache');
        const denied = await t.enter(lee, share, '/');
        assert.notStrictEqual(denied.status, 303, 'lee is not let in');
        assert.ok(!denied.grant.text.includes('My agent portal'), 'the "not for you" page keeps it private');
        const guest = await t.share(share.host, '/', { headers: { accept: 'text/html' } });
        assert.strictEqual(guest.status, 302, 'a stranger goes to sign in first');
        assert.ok(!String(guest.text || '').includes('My agent portal'));
    });

    await check('the share\'s page changes it; left as it was, it stays; emptied, it is gone', async () => {
        const changed = await t.get(`/shares/${share.id}/policy`, { as: kim, form: { mode: 'named', named: 'sam', note: 'Home dashboard' } });
        assert.strictEqual(changed.status, 303);
        const page = await t.get(`/shares/${share.id}`, { as: kim });
        assert.match(page.text, /<p class="cn-for">Home dashboard<\/p>/);
        assert.match(page.text, /<input name="note" maxlength="200" value="Home dashboard"/, 'the form holds it to edit');
        await t.get(`/shares/${share.id}/policy`, { as: kim, form: { mode: 'named', named: 'sam' } });
        assert.strictEqual((await t.get(`/api/v1/shares/${share.id}`, { as: kim })).json().share.note, 'Home dashboard', 'a form without the field keeps it');
        await t.get(`/shares/${share.id}/policy`, { as: kim, form: { mode: 'named', named: 'sam', note: '   ' } });
        assert.strictEqual((await t.get(`/api/v1/shares/${share.id}`, { as: kim })).json().share.note, null, 'only spaces clears it');
        const after = await t.get(`/shares/${share.id}`, { as: kim });
        assert.ok(!after.text.includes('class="cn-for"'));
    });

    await check('edit-orders-and-validation: an edit without the field keeps one saved meanwhile; a refused edit keeps the draft', async () => {
        await t.get(`/shares/${share.id}/policy`, { as: kim, form: { mode: 'named', named: 'sam', note: 'First words' } });
        // Another tab saves a new note between this edit's read and its write (the version moves only for who may open it).
        const db = t.ctx.s.db;
        const exec = db.exec;
        db.exec = async function (sql, params) {
            if (/^\s*UPDATE shares SET mode = /.test(sql)) {
                db.exec = exec;
                await exec.call(db, 'UPDATE shares SET note = $2 WHERE id = $1', [share.id, 'Saved in the other tab']);
            }
            return exec.call(this, sql, params);
        };
        try {
            const r = await t.get(`/api/v1/shares/${share.id}`, { as: kim, method: 'PATCH', json: { port: 8791 } });
            assert.ok(r.status < 300, `${r.status} ${r.text.slice(0, 200)}`);
        } finally { db.exec = exec; }
        const now = (await t.get(`/api/v1/shares/${share.id}`, { as: kim })).json().share;
        assert.strictEqual(now.local_port, 8791, 'the port it was asked for is saved');
        assert.strictEqual(now.note, 'Saved in the other tab', 'the note it did not name stays as the other tab saved it');

        // A port that is not one: nothing is saved, and the words the owner typed stay in the field, not the saved copy.
        const bad = await t.get(`/shares/${share.id}/policy`, { as: kim, form: { mode: 'named', named: 'sam', note: 'My new words & more', port: '99999' } });
        assert.strictEqual(bad.status, 422);
        assert.match(bad.text, /class="cn-error" role="alert">The port is a number from 1 to 65535\./);
        assert.match(bad.text, /<input name="note" maxlength="200" value="My new words &amp; more"/, 'the draft is still there to save again');
        assert.match(bad.text, /<p class="cn-for">Saved in the other tab<\/p>/, 'the header still says what is saved');
        assert.strictEqual((await t.get(`/api/v1/shares/${share.id}`, { as: kim })).json().share.note, 'Saved in the other tab', 'nothing was saved');
    });

    await check('only a person the gate let in reads it, on the web page; programs and JSON never get it', async () => {
        const words = 'Tom & Jerry <b>lab</b>';
        await t.get(`/shares/${share.id}/policy`, { as: kim, form: { mode: 'named', named: 'sam', note: words } });
        const e = await t.enter(sam, share, '/');
        const html = await t.share(share.host, '/', { cookie: e.cookie, headers: { accept: 'text/html' } });
        assert.strictEqual(html.status, 503);
        assert.ok(html.text.includes('What it is for: “Tom &amp; Jerry &lt;b&gt;lab&lt;/b&gt;”'), 'escaped on the page');
        assert.ok(!html.text.includes('<b>lab</b>'));
        assert.strictEqual(html.headers['cache-control'], 'no-store');
        const json = await t.share(share.host, '/', { cookie: e.cookie, headers: { accept: 'application/json' } });
        assert.strictEqual(json.status, 503);
        assert.strictEqual(json.headers['cache-control'], 'no-store');
        assert.ok(!json.text.includes('Tom') && !json.text.includes('Jerry'), `the JSON answer leaves it out: ${json.text}`);
        const made = await t.get(`/api/v1/shares/${share.id}/api-keys`, { as: kim, json: { name: 'script', per_minute: 100 } });
        assert.strictEqual(made.status, 201, made.text);
        const token = made.json().key;
        for (const accept of ['application/json', 'text/html']) {
            const r = await t.share(share.host, '/', { headers: { accept, authorization: `Bearer ${token}` } });
            assert.strictEqual(r.status, 503, `${accept}: ${r.text.slice(0, 200)}`);
            assert.ok(!r.text.includes('Tom') && !r.text.includes('Jerry'), `a program with a key never gets it (${accept})`);
        }
    });

    await check('waiting-page-wrap: 200 characters without a space wrap inside the card on a phone and on a desktop', async () => {
        const long = 'x'.repeat(250);
        const saved = await t.get(`/shares/${share.id}/policy`, { as: kim, form: { mode: 'named', named: 'sam', note: long } });
        assert.strictEqual(saved.status, 303);
        assert.strictEqual((await t.get(`/api/v1/shares/${share.id}`, { as: kim })).json().share.note, 'x'.repeat(200), 'kept to 200');
        const e = await t.enter(sam, share, '/');
        const html = (await t.share(share.host, '/', { cookie: e.cookie, headers: { accept: 'text/html' } })).text;
        assert.ok(html.includes(`<p class="for">What it is for: “${'x'.repeat(200)}”</p>`));
        const css = /<style>([\s\S]*?)<\/style>/.exec(html)[1];
        // The card is a grid item (min-width 0, so it may shrink to a phone) and its paragraphs break anywhere; no media
        // query takes either back, so it holds at every width.
        assert.match(css, /main\{[^}]*max-width:30rem;min-width:0[;}]/);
        assert.match(css, /(^|\})p\{[^}]*overflow-wrap:anywhere/);
        assert.match(css, /h1\{[^}]*overflow-wrap:anywhere/);
        assert.doesNotMatch(css, /overflow-wrap:(normal|break-word)|white-space:(nowrap|pre)/);
        assert.doesNotMatch(css.replace(/@media \(prefers-color-scheme:dark\)\{:root\{[^}]*\}\}/, ''), /@media/, 'no width rule changes it');
    });

    await check('grant-version: a code issued before its holder is removed gives no cookie, so not the note either', async () => {
        await t.get(`/shares/${share.id}/policy`, { as: kim, form: { mode: 'named', named: 'sam', note: 'Only for Sam' } });
        const g = await t.get(`/grant?share=${encodeURIComponent(share.id)}&next=%2F`, { as: sam });
        assert.strictEqual(g.status, 303, 'sam is let in and gets a code');
        const loc = new URL(g.headers.get('location'));
        // Before sam's browser swaps the code, the owner takes sam off and names lee instead.
        const removed = await t.get(`/shares/${share.id}/policy`, { as: kim, form: { mode: 'named', named: 'lee', note: 'Only for Sam' } });
        assert.strictEqual(removed.status, 303);
        const cb = await t.share(share.host, `${loc.pathname}${loc.search}`);
        assert.strictEqual(cb.status, 400, 'the code from the old policy is refused');
        assert.ok(!cb.headers['set-cookie'], 'and no cookie for the new policy is set');
        assert.ok(!cb.text.includes('Only for Sam'));
        const again = await t.enter(sam, share, '/');
        assert.notStrictEqual(again.status, 303, 'a fresh grant refuses sam too');
        // Someone the new policy lets in still gets through, and reads it.
        const lees = await t.enter(lee, share, '/');
        assert.strictEqual(lees.status, 303);
        const page = await t.share(share.host, '/', { cookie: lees.cookie, headers: { accept: 'text/html' } });
        assert.ok(page.text.includes('What it is for: “Only for Sam”'));
    });

    await check('ws-upgrade: a refused WebSocket handshake never carries the note, even with a good cookie and an HTML Accept', async () => {
        const e = await t.enter(lee, share, '/');
        assert.strictEqual(e.status, 303);
        const html = await t.share(share.host, '/ws', { cookie: e.cookie, headers: { accept: 'text/html' } });
        assert.ok(html.text.includes('What it is for: “Only for Sam”'), 'the same person reads it on the web page');
        const raw = await new Promise((resolve, reject) => {
            const chunks = [];
            const s = net.connect(t.port, '127.0.0.1', () => s.write(`GET /ws HTTP/1.1\r\nHost: ${share.host}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nAccept: text/html\r\nCookie: ${e.cookie}\r\n\r\n`));
            s.on('data', (c) => chunks.push(c));
            s.on('close', () => resolve(Buffer.concat(chunks).toString('utf8')));
            s.on('error', reject);
        });
        assert.match(raw, /^HTTP\/1\.1 503 /, raw.slice(0, 200));
        assert.ok(!raw.includes('Only for Sam') && !raw.includes('What it is for'), 'the handshake\'s answer leaves it out');
    });

    await check('edit-orders: a note-only edit keeps a port saved meanwhile', async () => {
        const db = t.ctx.s.db;
        const exec = db.exec;
        // Another tab saves a new port between this edit's read and its write (a port change does not move the version).
        db.exec = async function (sql, params) {
            if (/^\s*UPDATE shares SET mode = /.test(sql)) {
                db.exec = exec;
                await exec.call(db, 'UPDATE shares SET local_port = $2 WHERE id = $1', [share.id, 9123]);
            }
            return exec.call(this, sql, params);
        };
        try {
            const r = await t.get(`/api/v1/shares/${share.id}`, { as: kim, method: 'PATCH', json: { note: 'Words only' } });
            assert.ok(r.status < 300, `${r.status} ${r.text.slice(0, 200)}`);
        } finally { db.exec = exec; }
        const now = (await t.get(`/api/v1/shares/${share.id}`, { as: kim })).json().share;
        assert.strictEqual(now.note, 'Words only', 'the note it was asked for is saved');
        assert.strictEqual(now.local_port, 9123, 'the port it did not name stays as the other tab saved it');
    });

    await check('born-before: a note saved before visitors could read it stays the owner\'s until they save it where that is said', async () => {
        const made = await t.get('/api/v1/shares', { as: kim, json: { label: 'older', port: 8800, mode: 'named', named: ['sam'] } });
        assert.strictEqual(made.status, 201, made.text);
        const older = made.json().share;
        // What the running release's PATCH { note } writes: the column alone, when only its owner ever saw it.
        await t.ctx.s.db.exec('UPDATE shares SET note = $2 WHERE id = $1', [older.id, 'Payroll check, do not tell Sam']);
        t.ctx.proxy.forget(older.host);
        const e = await t.enter(sam, older, '/');
        assert.strictEqual(e.status, 303);
        const before = await t.share(older.host, '/', { cookie: e.cookie, headers: { accept: 'text/html' } });
        assert.strictEqual(before.status, 503);
        assert.ok(!before.text.includes('Payroll') && !before.text.includes('What it is for'), 'sam does not read a note written for the owner alone');
        const own = await t.get(`/shares/${older.id}`, { as: kim });
        assert.match(own.text, /<p class="cn-for">Payroll check, do not tell Sam<\/p>/, 'the owner still sees it');
        assert.match(own.text, /Only you see this for now/, 'and is told who reads it');
        // An edit that does not name the note leaves it the owner's.
        const port = await t.get(`/api/v1/shares/${older.id}`, { as: kim, method: 'PATCH', json: { port: 8801 } });
        assert.strictEqual(port.status, 200, port.text);
        const still = await t.share(older.host, '/', { cookie: e.cookie, headers: { accept: 'text/html' } });
        assert.ok(!still.text.includes('Payroll'), 'still the owner\'s after a port change');
        // Saved on the form that says who reads it, the people let in read it.
        const saved = await t.get(`/shares/${older.id}/policy`, { as: kim, form: { mode: 'named', named: 'sam', note: 'Payroll check' } });
        assert.strictEqual(saved.status, 303);
        const after = await t.share(older.host, '/', { cookie: e.cookie, headers: { accept: 'text/html' } });
        assert.ok(after.text.includes('What it is for: “Payroll check”'), after.text.slice(0, 300));
        assert.doesNotMatch((await t.get(`/shares/${older.id}`, { as: kim })).text, /Only you see this for now/);
    });

    await check('falsy: false, 0 and an empty string clear the note, as they always did, never the words "false" or "0"', async () => {
        await t.get(`/api/v1/shares/${share.id}`, { as: kim, method: 'PATCH', json: { note: 'Something' } });
        for (const note of [false, 0, '']) {
            await t.get(`/api/v1/shares/${share.id}`, { as: kim, method: 'PATCH', json: { note: 'Something' } });
            const r = await t.get(`/api/v1/shares/${share.id}`, { as: kim, method: 'PATCH', json: { note } });
            assert.strictEqual(r.status, 200, r.text);
            assert.strictEqual(r.json().share.note, null, `PATCH { note: ${JSON.stringify(note)} } clears it`);
        }
        const made = await t.get('/api/v1/shares', { as: kim, json: { label: 'zero', port: 8802, mode: 'owner', note: 0 } });
        assert.strictEqual(made.status, 201, made.text);
        assert.strictEqual(made.json().share.note, null, 'a share made with { note: 0 } has none');
    });

    await t.close();
    done();
})().catch((err) => { console.error(err); process.exit(1); });
