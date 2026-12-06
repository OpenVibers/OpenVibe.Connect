'use strict';
// The Notion row's test (12-06): Notion checks the client before the code, so a good client ID and secret with a
// made-up code answers 400 (invalid_grant, or invalid_request for a code that is not UUID-shaped), and a wrong pair
// answers 401 invalid_client. A good pair passes; a wrong one still fails.
const assert = require('assert');
const { PROVIDERS } = require('../server/settings');

const GOOD = Buffer.from('client-good:secret-good').toString('base64');
const answer = (status, body) => ({ ok: status < 300, status, json: async () => body });
const make = (goodAnswer) => async (url, opts = {}) => {
    assert.strictEqual(url, 'https://api.notion.com/v1/oauth/token');
    if ((opts.headers || {}).authorization !== `Basic ${GOOD}`) return answer(401, { error: 'invalid_client', error_description: 'Client authentication failed' });
    return goodAnswer;
};

(async () => {
    await PROVIDERS.notion.test({ clientId: 'client-good', clientSecret: 'secret-good', fetchImpl: make(answer(400, { error: 'invalid_request', error_description: 'body failed validation' })) });
    await PROVIDERS.notion.test({ clientId: 'client-good', clientSecret: 'secret-good', fetchImpl: make(answer(400, { error: 'invalid_grant', error_description: 'Invalid code.' })) });
    await assert.rejects(PROVIDERS.notion.test({ clientId: 'client-good', clientSecret: 'secret-wrong', fetchImpl: make(answer(400, { error: 'invalid_grant' })) }), 'a wrong secret fails');
    await assert.rejects(PROVIDERS.notion.test({ clientId: 'client-good', clientSecret: 'secret-good', fetchImpl: make(answer(500, { error: 'invalid_request' })) }), 'a server error is not a pass');
    console.log('notion sign-in test: a good pair passes on invalid_grant or invalid_request, a wrong pair fails: passed');
})().catch((e) => { console.error(e); process.exit(1); });
