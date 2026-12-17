'use strict';

const { serviceAuth } = require('openvibe-contracts');
const { ShareError } = require('./shares');
const USER = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;

function createNamedResolver({ config, fetchImpl = globalThis.fetch }) {
    const base = config.networkInternalUrl;
    const tokens = base && config.oauth.clientSecret ? serviceAuth.createTokenClient({
        tokenUrl: `${base}/oauth/token`, clientId: config.oauth.clientId, clientSecret: config.oauth.clientSecret,
        audience: 'openvibe.network', scope: 'identity.subject.resolve', fetchImpl,
    }) : null;
    const unavailable = () => new ShareError(503, 'identity.unavailable', 'OpenVibe could not check the people you named. Try again shortly.');

    return async function resolveNamed(names) {
        if (!names.length) return [];
        if (!tokens) throw unavailable();
        let headers;
        try { headers = await tokens.authHeaders(); } catch { throw unavailable(); }
        const lookup = async (name) => {
            let result, body;
            try {
                result = await fetchImpl(`${base}/internal/identity/resolve?username=${encodeURIComponent(name)}`, {
                    headers: { Accept: 'application/json', ...headers }, signal: AbortSignal.timeout(3500),
                });
                body = await result.json();
            } catch { throw unavailable(); }
            if (result.status !== 404 && !result.ok) throw unavailable();
            if (result.status === 404 || body?.subject?.type !== 'user' || !USER.test(body.subject.id)
                || body.deleted || body.banned || String(body.username).toLowerCase() !== name) {
                throw new ShareError(422, 'share.unknown_recipient', `Choose a current OpenVibe username for @${name}.`);
            }
            return [name, body.subject.id];
        };
        const entries = [];
        for (let i = 0; i < names.length; i += 8) entries.push(...await Promise.all(names.slice(i, i + 8).map(lookup)));
        return entries;
    };
}
module.exports = { createNamedResolver };
