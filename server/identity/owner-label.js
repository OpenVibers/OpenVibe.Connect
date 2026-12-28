'use strict';

const { ids, serviceAuth } = require('openvibe-contracts');
const { HANDLE, spelledHandle } = require('./handle');

// Presentation only, after the share's gate has decided. Cache service credentials, not names:
// a share's host and owner_username are historical and cannot identify its owner after a rename.
function createOwnerLabel({ config, fetchImpl = globalThis.fetch }) {
    const base = config.networkInternalUrl;
    const request = (url, init) => fetchImpl(url, { ...init, redirect: 'error' });
    const tokens = base && config.oauth.clientSecret ? serviceAuth.createTokenClient({
        tokenUrl: `${base}/oauth/token`, clientId: config.oauth.clientId, clientSecret: config.oauth.clientSecret,
        audience: 'openvibe.network', scope: 'identity.subject.resolve', fetchImpl: request, timeoutMs: 800,
    }) : null;

    return async function ownerLabel(share, { allowed = false } = {}) {
        const subject = share.owner_subject;
        if (!tokens || !ids.isSubjectId('user', subject)) return null;
        try {
            const result = await request(`${base}/internal/identity/resolve?subject_id=${encodeURIComponent(subject)}`, {
                headers: { Accept: 'application/json', ...await tokens.authHeaders() }, signal: AbortSignal.timeout(800),
            });
            if (!result.ok) return null;
            const person = await result.json();
            if (person?.subject?.type !== 'user' || person.subject.id !== subject || person.deleted || person.banned !== false
                || typeof person.username !== 'string' || !HANDLE.test(person.username)) return null;
            const handle = person.username.toLowerCase();
            // A denial page must not link an old share address to the owner's new name.
            if (!allowed && share.owner_username?.toLowerCase() !== handle) return null;
            const name = spelledHandle(person.display_name, handle);
            return name !== handle ? `${name} (@${handle})` : `@${handle}`;
        } catch { return null; } // Never substitute an old username, or change a grant, on a failed lookup.
    };
}

module.exports = { createOwnerLabel };
