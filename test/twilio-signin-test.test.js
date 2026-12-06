'use strict';
// The Twilio row's test (12-05, 12-06): a Standard API key (SK…) is checked on Messaging v1 (Twilio's Accounts endpoints
// answer only Main keys, so a good Standard key failed both /Accounts/SK….json and /Accounts.json); an account SID (AC…)
// still reads that account.
const assert = require('assert');
const { PROVIDERS } = require('../server/settings');

const seen = [];
const fetchImpl = async (url, opts = {}) => {
    seen.push({ url, auth: (opts.headers || {}).authorization || '' });
    const ok = (body) => ({ ok: true, status: 200, json: async () => body });
    if (url === 'https://messaging.twilio.com/v1/Services?PageSize=1') return ok({ services: [], meta: { page: 0 } });
    if (url.includes('/Accounts.json')) return { ok: false, status: 401, json: async () => ({ message: 'Authenticate', code: 20003 }) };
    if (url === 'https://api.twilio.com/2010-04-01/Accounts/ACtest.json') return ok({ sid: 'ACtest' });
    return { ok: false, status: 404, json: async () => ({ message: 'The requested resource was not found' }) };
};

(async () => {
    await PROVIDERS.twilio.test({ clientId: 'SKkey-sentinel', clientSecret: 'secret-sentinel', fetchImpl });
    assert.strictEqual(seen[0].url, 'https://messaging.twilio.com/v1/Services?PageSize=1', 'a Standard key is checked on Messaging v1, never Accounts');
    assert.ok(seen[0].auth.startsWith('Basic '), 'basic auth with the key and secret');
    await PROVIDERS.twilio.test({ clientId: 'ACtest', clientSecret: 'token-sentinel', fetchImpl });
    assert.strictEqual(seen[1].url, 'https://api.twilio.com/2010-04-01/Accounts/ACtest.json', 'an account SID reads its account');
    await assert.rejects(PROVIDERS.twilio.test({ clientId: 'ACother', clientSecret: 'x', fetchImpl }), 'an unknown account still fails');
    console.log('twilio sign-in test: SK keys are checked on Messaging v1, AC SIDs read their account: passed');
})().catch((e) => { console.error(e); process.exit(1); });
