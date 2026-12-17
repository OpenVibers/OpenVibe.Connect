'use strict';
// Task BK: Connect MCP discovery, command-line recipes executed on fixtures, and llms agent links.
const assert = require('assert');
const { execFileSync } = require('child_process');
const { boot } = require('./helpers/boot');
const { check, done } = require('./helpers/check');

const jq = (selector, body) => JSON.parse(execFileSync('jq', ['-c', selector], { input: body, encoding: 'utf8' }).trim());

(async () => {
    const t = await boot();
    const origin = String(t.config.baseUrl).replace(/\/+$/, '');
    try {
        await check('MCP card and agent descriptor advertise the network MCP server', async () => {
            const agent = await t.get('/.well-known/agent.json');
            assert.strictEqual(agent.status, 200);
            const manifest = agent.json();
            assert.strictEqual(manifest.id, 'connect');
            assert.deepStrictEqual(manifest.mcp, { transport: 'streamable-http', url: 'https://openvibe.services/mcp' });

            for (const path of ['/.well-known/mcp.json', '/.well-known/mcp']) {
                const mcp = await t.get(path);
                assert.strictEqual(mcp.status, 200, path);
                assert.match(String(mcp.headers.get('content-type') || ''), /^application\/json/);
                assert.strictEqual(mcp.headers.get('cache-control'), 'public, max-age=3600');
                const card = mcp.json();
                assert.strictEqual(card.site, 'connect.openvibe.link');
                assert.ok(card.servers.some((s) => s.url === 'https://openvibe.services/mcp' && s.transport === 'streamable-http'), path);
                assert.strictEqual(card.agentCard, 'https://connect.openvibe.link/.well-known/agent.json');
                assert.strictEqual(card.llms, 'https://connect.openvibe.link/llms.txt');
                assert.strictEqual(card.network_map, 'https://openvibe.network/llms.txt');
            }
        });

        await check('documented CLI recipes run on health, OpenAPI, release fixtures plus home Markdown', async () => {
            const healthRes = await t.get('/api/health');
            assert.strictEqual(healthRes.status, 200);
            const health = healthRes.json();
            assert.deepStrictEqual(jq('{service, version}', healthRes.text), { service: health.service, version: health.version }, 'health selector matches fixture');

            const open = await t.get('/openapi.json');
            assert.strictEqual(open.status, 200);
            const pathCount = jq('.paths | keys | length', open.text);
            assert.strictEqual(pathCount, Object.keys(open.json().paths || {}).length, 'OpenAPI selector matches fixture');
            assert.ok(pathCount > 0);

            const release = await t.get('/release.json');
            assert.strictEqual(release.status, 200);
            assert.deepStrictEqual(jq('{service, release}', release.text), { service: release.json().service, release: release.json().release }, 'release selector matches fixture');

            const md = await t.get('/', { headers: { accept: 'text/markdown' } });
            assert.strictEqual(md.status, 200);
            assert.match(String(md.headers.get('content-type') || ''), /^text\/markdown/);
            assert.ok(md.text.includes('OpenVibe Connect'), 'home Markdown twin answers with the public page');
            const html = await t.get('/', { headers: { accept: 'text/html' } });
            assert.strictEqual(html.status, 200);
            assert.match(String(html.headers.get('content-type') || ''), /^text\/html/);
        });

        await check('llms.txt has one Command line block, agent links and Optional last; llms-full keeps recipes before the README', async () => {
            const r = await t.get('/llms.txt');
            assert.strictEqual(r.status, 200);
            const text = r.text;
            assert.strictEqual((text.match(/## Command line/g) || []).length, 1, 'one Command line section');
            assert.ok(text.includes(`curl -fsS "${origin}/api/health" | jq '{service, version}'`), 'health recipe');
            assert.ok(text.includes(`curl -fsS "${origin}/openapi.json" | jq '.paths | keys | length'`), 'OpenAPI recipe');
            assert.ok(text.includes(`curl -fsS "${origin}/release.json" | jq '{service, release}'`), 'release recipe');
            assert.ok(text.includes(`curl -fsS -H "Accept: text/markdown" "${origin}/" | head -20`), 'Markdown recipe');
            assert.ok(text.includes(`${origin}/.well-known/agent.json`), 'agent descriptor linked');
            assert.ok(text.includes(`${origin}/.well-known/mcp.json`), 'MCP card linked');
            assert.ok(text.includes(`${origin}/openapi.json`), 'OpenAPI linked');
            assert.ok(text.includes('https://openvibe.network/agents'), 'network front door linked');
            assert.ok(text.includes('```\n\n## Optional\n'), 'Command line ends before Optional');
            assert.ok(text.includes('\n## Optional\n') && text.lastIndexOf('\n## ') === text.indexOf('\n## Optional\n'), 'Optional remains last');

            const full = await t.get('/llms-full.txt');
            assert.strictEqual(full.status, 200);
            assert.strictEqual((full.text.match(/## Command line/g) || []).length, 1, 'one Command line section in full text');
            assert.ok(full.text.indexOf('## Command line') < full.text.indexOf('## The documentation (README)'), 'recipes come before the README');
            assert.ok(full.text.includes(`curl -fsS "${origin}/api/health" | jq '{service, version}'`), 'full text carries recipes');
            assert.ok(full.text.includes('## The documentation (README)'), 'README remains in full text');
        });
    } finally {
        await t.close();
    }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
