'use strict';
// Actual mounted server-rendered home with pinned CSS and made-up records. Native fragment focus needs no script;
// the shared account/runtime scripts are not loaded in this isolated page.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const h = require('openvibe-shared/browser-harness');
const { BUILTIN_THEMES, deriveTokens } = require('openvibe-shared/builtin-themes');
const { home } = require('../server/views');
const { layout } = require('../server/render/layout');
const viewer = { kind: 'user', username: 'fixture', role: 'member' };
const row = (id) => ({ id, host: `${id}.example.test`, status: 'active', local_port: 1234, mode: 'owner' });
const cases = {
    guest: { viewer: null, stats: { connected: 3, shares: 5 } },
    empty: { viewer, stats: { connected: 3, shares: 5 } },
    own: { viewer, stats: { connected: 3, shares: 5 }, shares: [row('one'), row('two')], connectedIds: new Set(['one']) },
    nobody: { viewer, stats: { connected: 0, shares: 0 } },
};
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('home-counts-chrome: skipped (Chrome unavailable)'); process.exit(0); }
(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'connect-home-counts-'));
    const app = express();
    app.use('/shared', require('openvibe-shared/serve').handler());
    app.use(express.static(path.join(__dirname, '..', 'public')));
    app.get('/', (req, res) => {
        const t = BUILTIN_THEMES.find(x => x.name === req.query.theme);
        const fixture = cases[req.query.scene];
        if (!t || !fixture) return res.status(404).end();
        const baseUrl = 'https://connect.example.test';
        const vars = Object.entries(deriveTokens(t.variables)).filter(([k]) => k.startsWith('--')).map(([k,v]) => `${k}:${v}!important`).join(';');
        const html = layout({ viewer: fixture.viewer, config: { baseUrl }, path: '/', body: home({ baseUrl, ...fixture }) });
        res.type('html').send(html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '').replace('<html ', `<html data-theme-mode="${t.mode}" data-ov-motion="off" `).replace('</head>', `<style>:root{${vars};color-scheme:${t.mode}}</style></head>`));
    });
    const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    let browser;
    try {
        browser = await h.launch({ tmpDir: tmp });
        const base = 'http://127.0.0.1:' + server.address().port;
        for (const width of [390, 1280]) for (const theme of ['Paper', 'Vibe']) {
            for (const scene of ['guest', 'empty', 'own', 'nobody']) {
                const context = await browser.newContext();
                const page = await h.openPage(browser, context, { width, height: 844, block: ['https://*'] });
                try {
                    await page.goto(`${base}/?theme=${theme}&scene=${scene}`, { maxMs: 3500 });
                    const got = await page.evaluate(`(()=>{
                        const main=document.querySelector('main');
                        const selectors='.sc-room-start,.sc-scene-go,.cn-tools-a,.cn-share a,.cn-yours .ovk-btn,.cn-yours button,.cn-yours .cn-field input,.cn-yours select,.cn-yours .cn-modes label';
                        return {proof:[...main.querySelectorAll('.sc-room-proof li')].map(e=>e.innerText.replace(/\\s+/g,' ').trim()),heading:main.querySelector('#cn-yours-h')?.innerText||null,
                            empty:main.querySelector('.ovk-empty-title')?.innerText||null,personal:main.querySelectorAll('.cn-share').length,
                            invitation:main.querySelectorAll('a[href="/auth/login?next=%2F%23new"]').length,form:!!main.querySelector('form[action="/shares"]'),
                            viewport:innerWidth,scroll:document.documentElement.scrollWidth,mode:document.documentElement.dataset.themeMode,
                            small:[...main.querySelectorAll(selectors)].map(e=>({text:(e.innerText||e.name||'control').trim().slice(0,60),h:e.getBoundingClientRect().height,w:e.getBoundingClientRect().width})).filter(e=>e.h<44||e.w<44)};
                    })()`);
                    assert.ok(got.scroll <= got.viewport + 1, `page overflows ${width}/${theme}/${scene}: ${got.scroll}/${got.viewport}`);
                    assert.equal(got.mode, theme === 'Paper' ? 'light' : 'dark');
                    assert.deepEqual(got.small, [], `44 px control target ${width}/${theme}/${scene}`);
                    if (scene === 'nobody') assert.deepEqual(got.proof, []);
                    else assert.deepEqual(got.proof, ['3 shares connected on OpenVibe now LIVE', '5 shares open on OpenVibe']);
                    if (scene === 'guest') assert.deepEqual([got.heading, got.empty, got.personal, got.invitation, got.form], [null, null, 0, 1, false]);
                    else assert.deepEqual([got.heading, got.empty, got.personal, got.invitation, got.form], ['Your shares', scene === 'own' ? null : 'No shares yet', scene === 'own' ? 2 : 0, 0, true]);
                    if (scene === 'empty') {
                        const key = { key:'Enter', code:'Enter', windowsVirtualKeyCode:13, nativeVirtualKeyCode:13 };
                        await page.evaluate(`document.querySelector('.cn-yours .ovk-empty a[href="#new"]').focus()`);
                        await page.send('Input.dispatchKeyEvent', { type:'rawKeyDown', ...key });
                        await page.send('Input.dispatchKeyEvent', { type:'keyUp', ...key });
                        await h.eventually(async () => assert.equal(await page.evaluate('document.activeElement.name'), 'label'), { timeout: 1000 });
                        // Same hash again, this time by pointer, after focus moved away. No form is submitted.
                        const tap = await page.evaluate(`(()=>{const a=document.querySelector('.cn-yours .ovk-empty a[href="#new"]'); document.querySelector('input[name="port"]').focus();a.scrollIntoView({block:'center'});const r=a.getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2}})()`);
                        if (width === 390) {
                            await page.send('Input.dispatchTouchEvent', {type:'touchStart', touchPoints:[tap]});
                            await page.send('Input.dispatchTouchEvent', {type:'touchEnd', touchPoints:[]});
                        } else {
                            await page.send('Input.dispatchMouseEvent', {type:'mousePressed', ...tap, button:'left', clickCount:1});
                            await page.send('Input.dispatchMouseEvent', {type:'mouseReleased', ...tap, button:'left', clickCount:1});
                        }
                        await h.eventually(async () => assert.equal(await page.evaluate('document.activeElement.name'), 'label'), { timeout: 1000 });
                        const target = await page.evaluate(`(()=>{const r=document.activeElement.getBoundingClientRect();return{top:r.top,bottom:r.bottom,viewport:innerHeight,hash:location.hash}})()`);
                        assert.ok(target.top >= 0 && target.bottom <= target.viewport && target.hash === '#new', 'first input is focused inside the viewport');
                    }
                    console.log('mounted home', width, theme, scene, got.scroll + '/' + got.viewport);
                } finally { await page.close(); await context.dispose(); }
            }
        }
    } finally { if (browser) await browser.close(); await new Promise(resolve => server.close(resolve)); fs.rmSync(tmp, { recursive: true, force: true }); }
})().catch(err => { console.error(err); process.exitCode = 1; });
