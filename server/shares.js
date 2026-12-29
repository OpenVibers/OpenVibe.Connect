'use strict';

/**
 * Shares: one port on a person's machine, served at https://<label>--<user>.<domain> behind OpenVibe sign-in.
 *
 *   create(owner, { label, port, mode, named, note })  → { share, key }   the key is returned once, never stored
 *   list(ownerSubject), get(id), byHost(host), byKey(key)
 *   setPolicy(owner, id, { mode, named, offline_site }) bumps policy_version when who may open it changes
 *   offlineSite(value, { domain, scheme })             the CON-17 fallback rule (pure): a site on the domain, or null
 *   rotateKey(owner, id) → key                         the old key stops working; a connected tunnel is closed
 *   bindNode(owner, id, machine | null)                one of the owner's computers serves it (CON-4); the key stops
 *                                                      working while one is bound. null: back to a new connect key
 *   byNode(nodeId)                                     the open shares a computer serves
 *   revoke(owner, id)                                  the host answers 410 from now on
 *   hostFor(label, username), parseHost(host)          the naming rule (pure)
 *
 * Names: the label and the person's handle are DNS-safe (a–z, 0–9, single hyphens, no hyphen at either end), joined
 * by "--". OpenVibe.Space's site names can never contain "--" (its NAME_RE), so a share never takes a Space site's
 * name and Space never takes a share's. The whole label is at most 63 characters.
 *
 * Modes (website.policy@1's subset that v0 serves): owner (only the person who made it), named (the owner and the
 * OpenVibe usernames listed) and signin (anyone signed in to OpenVibe). A public share waits for the abuse screen
 * and the Public Suffix List entry (ADR-057, CON-9 and CON-21), so it is refused here. Since anyone can make an
 * OpenVibe account, "anyone signed in" is nearly public too: like Space's public publishing, it is open to OpenVibe
 * staff (Network role admin) until the abuse check is in.
 */
const crypto = require('crypto');

const LABEL_RE = /^[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){0,39}$/;
const BINDINGS = Symbol('named immutable recipients');
const sameBindings = (a, b) => a === b || Boolean(a && b && Object.keys(a).length === Object.keys(b).length
    && Object.entries(a).every(([k, v]) => Object.hasOwn(b, k) && b[k] === v));
const MODES = ['owner', 'named', 'signin'];
const RESERVED_LABELS = new Set(['www', 'api', 'app', 'admin', 'connect', 'hooks', 'edge', 'share', 'status', 'mail', 'space', 'auth', 'login', 'openvibe']);
const USERNAME_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/;
// How long a share may stay open by itself (CON-6): 10 minutes to 30 days, or until its owner closes it (null).
const EXPIRES_MIN = 600;
const EXPIRES_MAX = 30 * 86400;
// What a report can be about (CON-9 v0). Copyright goes to the DMCA page too; the form says so.
const REPORT_REASONS = {
    phishing: 'It pretends to be someone else to get passwords or payment details',
    malware: 'It offers harmful files or software',
    illegal: 'Illegal content',
    copyright: 'It copies my work',
    abuse: 'Harassment, threats or spam',
    other: 'Something else',
};
const SIGNIN_NOT_YET = '"Anyone signed in" opens with the abuse check. For now, name the people who may open it.';

/** What a staff decision on a report can be (share_report_decisions.action). */
const DECISIONS = new Set(['closed_share', 'dismissed', 'reopened']);
const isStaff = (owner) => Boolean(owner && owner.role === 'admin');
// A Space site's name: one DNS label with single hyphens, so never a share's "--" host (OpenVibe.Space's NAME_RE).
const SITE_LABEL_RE = /^[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){0,62}$/;
// What a share is for, in the owner's words (the Link family 12-05: an address alone said nothing): one line of at most
// 200 characters, its spaces and line breaks folded; empty clears it. The owner and the people let in see it, nobody else.
function purpose(value) {
    if (!value) return null; // null, '', false, 0: no note, as an API client could always clear it
    const text = String(value).replace(/\s+/g, ' ').trim().slice(0, 200).trim();
    return text || null;
}

const OFFLINE_SITE_HELP = 'The fallback is one of your OpenVibe.Space sites: https://<name>.openvibe.website, optionally with a path.';

/**
 * Where a browser goes while a share's computer is off (CON-17): '' / null / undefined-as-cleared → null; otherwise
 * a Space site on the Website domain (https://<name>.openvibe.website, one label, never a share's "--" host), no port
 * and no credentials, a path and query allowed, the fragment dropped. Anything else throws, so a share can never send
 * its visitors off the allowed domain.
 */
function offlineSite(value, { domain, scheme = 'https' }) {
    if (value == null || String(value).trim() === '') return null;
    let u;
    try { u = new URL(String(value).trim()); } catch { throw new ShareError(422, 'share.invalid_offline_site', OFFLINE_SITE_HELP); }
    const suffix = `.${domain}`;
    const label = u.hostname.endsWith(suffix) ? u.hostname.slice(0, -suffix.length) : '';
    if (u.protocol !== `${scheme}:` || u.port || u.username || u.password || !SITE_LABEL_RE.test(label)) {
        throw new ShareError(422, 'share.invalid_offline_site', OFFLINE_SITE_HELP);
    }
    u.hash = '';
    if (u.href.length > 300) throw new ShareError(422, 'share.invalid_offline_site', 'That address is too long.');
    return u.href;
}

class ShareError extends Error {
    constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

/** A person's OpenVibe username as one DNS-safe handle ("Japanese_Old.Guy" → "japanese-old-guy"). */
function handleOf(username) {
    return String(username || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 30).replace(/-+$/, '');
}

function hostFor(label, username, domain) {
    const handle = handleOf(username);
    if (!handle) return null;
    const first = `${label}--${handle}`;
    if (first.length > 63) return null;
    return `${first}.${domain}`;
}

/** The share label in a host, or null: "agents--alex.openvibe.link" → { label: 'agents', handle: 'alex' }. */
function parseHost(host, domain) {
    if (Array.isArray(domain)) return domain.map((d) => parseHost(host, d)).find(Boolean) || null;
    const h = String(host || '').toLowerCase().replace(/:\d+$/, '');
    const suffix = `.${domain}`;
    if (!h.endsWith(suffix)) return null;
    const first = h.slice(0, -suffix.length);
    if (!first || first.length > 63 || first.includes('.')) return null;
    const at = first.indexOf('--');
    if (at <= 0) return null;
    const label = first.slice(0, at);
    const handle = first.slice(at + 2);
    if (!LABEL_RE.test(label) || !LABEL_RE.test(handle)) return null;
    return { host: h, label, handle };
}

const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
function newKey() { return `ovc_${crypto.randomBytes(32).toString('base64url')}`; }

function normalizeNamed(list) {
    const raw = Array.isArray(list) ? list : String(list || '').split(/[\s,]+/);
    const out = [];
    for (const item of raw) {
        const u = String(item || '').trim().replace(/^@/, '');
        if (!u) continue;
        if (!USERNAME_RE.test(u)) throw new ShareError(422, 'share.invalid_username', `"${u.slice(0, 64)}" is not an OpenVibe username`);
        const lower = u.toLowerCase();
        if (!out.includes(lower)) out.push(lower);
    }
    if (out.length > 50) throw new ShareError(422, 'share.too_many_people', 'A share can name up to 50 people.');
    return out;
}

/** `expires_in` as given (seconds; '' / null / 0 / 'never' = no end) → seconds or null; a bad one throws. */
function expiresIn(value) {
    if (value == null || value === '' || value === 0 || value === '0' || value === 'never') return null;
    const n = Number(value);
    if (!Number.isInteger(n) || n < EXPIRES_MIN || n > EXPIRES_MAX) {
        throw new ShareError(422, 'share.invalid_expiry', 'A share can close itself after 10 minutes to 30 days, or stay open until you close it.');
    }
    return n;
}

function createShares(s, { config, resolveNamed, onClose = null, log = console }) {
    const { db } = s;
    const domain = config.shares.domain;
    const scheme = config.shares.scheme;
    const domains = config.shares.domains || [domain];
    const aliases = (host) => {
        const p = parseHost(host, domains);
        return p ? domains.map((d) => `${p.label}--${p.handle}.${d}`) : [];
    };
    // An address is every row ever served at "<label>--<handle>", on each domain: a close after a report holds the
    // address, not one row of it (an owner may have made the share again there since the report).
    const hostsOf = (host) => { const a = aliases(host); return a.length ? a : [String(host || '').toLowerCase()]; };
    const addressKey = (host) => { const p = parseHost(host, domains); return p ? `${p.label}--${p.handle}` : String(host || '').toLowerCase(); };
    // A report decision and a new share at the same address take this lock in their transaction, so a close and a
    // share made at that moment cannot cross (the close missing the new share, or the share made at a closed address).
    const lockAddress = (t, host) => t.maybe('SELECT pg_advisory_xact_lock(hashtext($1)) IS NULL AS locked', [`connect.address:${addressKey(host)}`]);
    const closedAfterReport = async (t, host) => Boolean(await t.maybe("SELECT 1 AS one FROM shares WHERE host = ANY($1::text[]) AND closed_reason = 'report' LIMIT 1", [hostsOf(host)]));
    /** Make a share row, unless OpenVibe closed that address after a report (checked under the address lock). */
    async function insertShare(host, refusal, sql, values) {
        await s.tx(async (t) => {
            await lockAddress(t, host);
            if (await closedAfterReport(t, host)) throw new ShareError(409, 'share.closed_after_report', refusal);
            await t.exec(sql, values);
        });
    }
    const CLOSED_AFTER_REPORT = 'OpenVibe closed the share at that address after a report. Pick another name, or write to OpenVibe to have the decision looked at again.';

    const urlOf = (row) => `${scheme}://${row.host}`;
    function view(row) {
        if (!row) return null;
        const parsed = parseHost(row.host, domains);
        if (parsed) row = { ...row, host: `${parsed.label}--${parsed.handle}.${domain}` };
        return {
            id: row.id,
            owner_subject: row.owner_subject,
            owner_username: row.owner_username,
            label: row.label,
            host: row.host,
            url: urlOf(row),
            local_port: Number(row.local_port),
            mode: row.mode,
            party_slug: row.party_slug || null,
            ...(row.link_egress ? { link_egress: true, node_name: row.node_name || null } : {}),
            ...(row.link_preview ? { link_preview: true } : {}),
            named: Array.isArray(row.named) ? row.named : [],
            named_requires_review: row.mode === 'named' && Array.isArray(row.named) && row.named.length > 0 && row.named_subjects == null,
            [BINDINGS]: row.named_subjects ?? null,
            status: row.status,
            policy_version: Number(row.policy_version),
            key_prefix: row.node_id ? null : row.key_prefix,
            // Served by one of the owner's computers, as OpenVibe Link (CON-4): its Network node principal and name.
            node: row.node_id ? { id: row.node_id, name: row.node_name || 'A computer' } : null,
            note: row.note || null,
            // The people let in read it (the waiting page) only once it was saved where that is said: a note saved
            // before it was shown to anyone but its owner stays the owner's (migrations/0023_share_note_shown.sql).
            note_shown: Boolean(row.note && row.note_shown),
            created_at: iso(row.created_at),
            updated_at: iso(row.updated_at),
            revoked_at: iso(row.revoked_at),
            expires_at: iso(row.expires_at),
            // 'report' while a close after a report stands; an overturned one ('report_overturned', kept so staff can uphold
            // it) is no longer anyone's reason, as before it was kept.
            closed_reason: row.closed_reason === 'report' ? 'report' : null,
            // CON-17: where a browser goes while the computer is off (one of the sites on the domain), or null.
            offline_site: row.offline_site || null,
            // It closed itself: revoked at (or just after) the time it was given.
            expired: row.status === 'revoked' && Boolean(row.expires_at && row.revoked_at && new Date(row.revoked_at) >= new Date(row.expires_at)),
            last_connected_at: iso(row.last_connected_at),
            last_visit_at: iso(row.last_visit_at),
            requests: Number(row.requests || 0),
            bytes_in: Number(row.bytes_in || 0),
            bytes_out: Number(row.bytes_out || 0),
        };
    }

    async function list(ownerSubject) {
        const rows = await db.many("SELECT * FROM shares WHERE owner_subject = $1 ORDER BY status = 'active' DESC, created_at DESC LIMIT 100", [ownerSubject]);
        return rows.map(view);
    }
    async function get(id) { return view(await db.maybe('SELECT * FROM shares WHERE id = $1', [String(id || '')])); }
    async function byHost(host) {
        return view(await db.maybe("SELECT * FROM shares WHERE host = ANY($1::text[]) ORDER BY status = 'active' DESC, created_at DESC LIMIT 1", [aliases(host)]));
    }
    async function byKey(key) {
        if (typeof key !== 'string' || !/^ovc_[A-Za-z0-9_-]{43}$/.test(key)) return null;
        return view(await db.maybe('SELECT * FROM shares WHERE key_hash = $1', [sha256(key)]));
    }

    async function owned(owner, id) {
        const share = await get(id);
        if (!share || share.owner_subject !== owner.subject) throw new ShareError(404, 'share.not_found', 'No such share.');
        return share;
    }

    async function bindRecipients(names, existing = {}) {
        const previous = existing || {};
        const missing = names.filter((name) => !Object.hasOwn(previous, name));
        const supplied = new Map(missing.length ? await resolveNamed(missing) : []);
        return Object.fromEntries(names.map((name) => [name, Object.hasOwn(previous, name) ? previous[name] : supplied.get(name)]));
    }

    async function create(owner, input = {}) {
        if (!owner || !owner.subject || !owner.username) throw new ShareError(401, 'token.required', 'Sign in to make a share.');
        const label = String(input.label || '').trim().toLowerCase();
        if (!LABEL_RE.test(label)) throw new ShareError(422, 'share.invalid_label', 'A name is 1–40 characters: a–z, 0–9 and single hyphens, not at either end.');
        if (RESERVED_LABELS.has(label)) throw new ShareError(422, 'share.reserved_label', `"${label}" is kept for OpenVibe itself. Pick another name.`);
        const port = Number(input.port);
        if (!Number.isInteger(port) || port < 1 || port > 65535) throw new ShareError(422, 'share.invalid_port', 'The port is a number from 1 to 65535.');
        const mode = input.mode == null || input.mode === '' ? 'owner' : String(input.mode);
        if (mode === 'public') throw new ShareError(422, 'share.public_not_yet', 'Public shares open once the abuse check is in. For now a share asks every visitor to sign in with OpenVibe.');
        if (!MODES.includes(mode)) throw new ShareError(422, 'share.invalid_mode', `Who can open it: ${MODES.join(', ')}.`);
        if (mode === 'signin' && !isStaff(owner)) throw new ShareError(403, 'share.signin_not_yet', SIGNIN_NOT_YET);
        const named = normalizeNamed(input.named);
        const bound = mode === 'named' ? await bindRecipients(named) : {};
        const host = hostFor(label, owner.username, domain);
        if (!host) throw new ShareError(422, 'share.name_too_long', 'That name and your username make an address longer than 63 characters. Pick a shorter name.');
        const note = purpose(input.note);
        const ttl = expiresIn(input.expires_in);

        const live = await db.one("SELECT count(*)::int AS n FROM shares WHERE owner_subject = $1 AND status = 'active' AND NOT link_preview", [owner.subject]);
        if (live.n >= config.shares.perPerson) throw new ShareError(409, 'share.limit', `You have ${live.n} shares open, the most for now. Close one first.`);
        // A host someone else used stays theirs (a revoked share holds its address, so nobody else can serve on links
        // that still point there). The owner may reuse their own.
        const taken = await db.maybe('SELECT owner_subject, status FROM shares WHERE host = ANY($1::text[]) ORDER BY created_at DESC LIMIT 1', [aliases(host)]);
        if (taken && (taken.status === 'active' || taken.owner_subject !== owner.subject)) {
            throw new ShareError(409, 'share.taken', taken.owner_subject === owner.subject ? 'You already have a share with that name.' : 'That address is taken. Pick another name.');
        }
        const key = newKey();
        const id = s.newId('shr');
        try {
            // A share OpenVibe closed after a report stays closed: its address keeps saying why until staff overturn
            // the close (every report on it dismissed). Until then the owner cannot serve it again, from any row of it.
            await insertShare(host, CLOSED_AFTER_REPORT,
                `INSERT INTO shares (id, owner_subject, owner_username, label, host, local_port, mode, named, key_prefix, key_hash, note, expires_at, named_subjects, note_shown)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11, CASE WHEN $12::int IS NULL THEN NULL ELSE now() + make_interval(secs => $12::int) END, $13::jsonb, $14)`,
                [id, owner.subject, String(owner.username).slice(0, 64), label, host, port, mode, JSON.stringify(named), key.slice(0, 10), sha256(key), note, ttl, JSON.stringify(bound), note !== null],
            );
        } catch (err) {
            if (err && err.code === '23505') throw new ShareError(409, 'share.taken', 'That address is taken. Pick another name.');
            throw err;
        }
        return { share: await get(id), key };
    }

    async function setPolicy(owner, id, input = {}) {
        const share = await owned(owner, id);
        if (share.party_slug) throw new ShareError(403, 'share.party_managed', 'The party manages this share');
        if (share.status !== 'active') throw new ShareError(410, 'share.revoked', 'That share is closed.');
        const mode = input.mode == null ? share.mode : String(input.mode);
        if (mode === 'public') throw new ShareError(422, 'share.public_not_yet', 'Public shares open once the abuse check is in.');
        if (!MODES.includes(mode)) throw new ShareError(422, 'share.invalid_mode', `Who can open it: ${MODES.join(', ')}.`);
        if (mode === 'signin' && mode !== share.mode && !isStaff(owner)) throw new ShareError(403, 'share.signin_not_yet', SIGNIN_NOT_YET);
        const named = input.named === undefined ? share.named : normalizeNamed(input.named);
        if (share.named_requires_review && mode === 'named' && input.named !== undefined
            && input.confirm_named !== true && input.confirm_named !== '1') {
            throw new ShareError(409, 'share.confirm_recipients', 'Confirm the people you intend to share with before saving.');
        }
        const previous = share[BINDINGS];
        const bound = mode !== 'named' ? {} : input.named === undefined && share.mode === 'named'
            ? previous : await bindRecipients(named, previous);
        // port and note: undefined keeps the column as it is when the row is written, so an edit that leaves one out never
        // puts back the copy read above over one saved meanwhile (the version only moves when who may open it changes).
        const keepPort = input.port === undefined;
        const port = keepPort ? null : Number(input.port);
        if (!keepPort && (!Number.isInteger(port) || port < 1 || port > 65535)) throw new ShareError(422, 'share.invalid_port', 'The port is a number from 1 to 65535.');
        const keepNote = input.note === undefined;
        const note = keepNote ? null : purpose(input.note);
        const policyChanged = mode !== share.mode || JSON.stringify(named) !== JSON.stringify(share.named) || !sameBindings(bound, previous);
        // offline_site: undefined keeps it; '' / null clears it (not a policy change: nobody is signed out).
        const keepOffline = input.offline_site === undefined;
        const offline = keepOffline ? null : offlineSite(input.offline_site, { domain: domain === 'openvibe.link' ? 'openvibe.website' : domain, scheme });
        // expires_in: undefined keeps the time it has; null / '' / 'never' takes it away; seconds set it from now.
        const keepExpiry = input.expires_in === undefined || input.expires_in === 'keep';
        const ttl = keepExpiry ? null : expiresIn(input.expires_in);
        const changed = await db.exec(
            `UPDATE shares SET mode = $2, named = $3::jsonb, local_port = CASE WHEN $14::boolean THEN local_port ELSE $4::int END, note = CASE WHEN $13::boolean THEN note ELSE $5 END, note_shown = CASE WHEN $13::boolean THEN note_shown ELSE true END, updated_at = now(),
                    policy_version = policy_version + $6,
                    expires_at = CASE WHEN $7::boolean THEN expires_at WHEN $8::int IS NULL THEN NULL ELSE now() + make_interval(secs => $8::int) END,
                    offline_site = CASE WHEN $9::boolean THEN offline_site ELSE $10 END, named_subjects = $11::jsonb
              WHERE id = $1 AND policy_version = $12 AND status = 'active'`,
            [share.id, mode, JSON.stringify(named), port, note, policyChanged ? 1 : 0, keepExpiry, ttl, keepOffline, offline, JSON.stringify(bound), share.policy_version, keepNote, keepPort],
        );
        if (!changed) throw new ShareError(409, 'share.policy_changed', 'This policy changed. Reload it and try again.');
        return get(share.id);
    }

    async function rotateKey(owner, id) {
        const share = await owned(owner, id);
        if (share.party_slug) throw new ShareError(403, 'share.party_managed', 'The party manages this share');
        if (share.status !== 'active') throw new ShareError(410, 'share.revoked', 'That share is closed.');
        const key = newKey();
        // A new key means the key serves it: a computer bound as OpenVibe Link is let go (CON-4).
        await db.exec('UPDATE shares SET key_prefix = $2, key_hash = $3, node_id = NULL, node_name = NULL, updated_at = now() WHERE id = $1', [share.id, key.slice(0, 10), sha256(key)]);
        return { share: await get(share.id), key };
    }

    /**
     * One of the owner's computers serves the share (CON-4): `machine` is { id: 'lnk_…', name }, already checked to be
     * the owner's and active (the route asks Network with the owner's own token). The connect key is replaced by one
     * nobody is shown, so only that computer, with its node token and a tunnel token, can serve it now. null unbinds
     * and returns a new key (shown once), for the one-file client again.
     */
    async function bindNode(owner, id, machine) {
        const share = await owned(owner, id);
        if (share.party_slug) throw new ShareError(403, 'share.party_managed', 'The party manages this share');
        if (share.status !== 'active') throw new ShareError(410, 'share.revoked', 'That share is closed.');
        const key = newKey();
        if (machine) {
            await db.exec('UPDATE shares SET node_id = $2, node_name = $3, key_prefix = $4, key_hash = $5, updated_at = now() WHERE id = $1',
                [share.id, machine.id, String(machine.name || '').slice(0, 80) || null, 'node', sha256(key)]);
            return { share: await get(share.id), key: null };
        }
        await db.exec('UPDATE shares SET node_id = NULL, node_name = NULL, key_prefix = $2, key_hash = $3, updated_at = now() WHERE id = $1',
            [share.id, key.slice(0, 10), sha256(key)]);
        return { share: await get(share.id), key };
    }

    async function byNode(nodeId) {
        const rows = await db.many("SELECT * FROM shares WHERE node_id = $1 AND status = 'active' ORDER BY created_at DESC LIMIT 100", [String(nodeId || '')]);
        return rows.map(view);
    }

    async function createEgress({ node, owner, name, port }) {
        if (!/^lnk_[0-9A-HJKMNP-TV-Z]{26}$/.test(node) || !/^usr_[0-9A-HJKMNP-TV-Z]{26}$/.test(owner) ||
            !Number.isInteger(port) || port < 1 || port > 65535) throw new ShareError(422, 'egress.invalid', 'Invalid computer');
        const old = await db.maybe("SELECT * FROM shares WHERE node_id = $1 AND link_egress AND status = 'active'", [node]);
        if (old) {
            if (old.owner_subject !== owner) throw new ShareError(403, 'egress.owner_mismatch', 'Computer owner changed');
            await db.exec('UPDATE shares SET local_port = $2, updated_at = now() WHERE id = $1', [old.id, port]);
            return get(old.id);
        }
        const id = s.newId('shr');
        const handle = node.slice(4).toLowerCase();
        const hash = sha256(crypto.randomBytes(32).toString('hex'));
        const host = hostFor('egress', handle, domain);
        // The computer's Link address is one per computer: closed after a report, it stays closed when the computer asks again.
        await insertShare(host, 'OpenVibe closed this computer\'s Link address after a report. Write to OpenVibe to have the decision looked at again.',
            `INSERT INTO shares(id, owner_subject, owner_username, label, host, local_port, mode,
            key_prefix, key_hash, node_id, node_name, link_egress) VALUES ($1,$2,$3,'egress',$4,$5,'owner','',$6,$7,$8,true)`,
            [id, owner, handle, host, port, hash, node, String(name || 'My computer').slice(0, 100)]);
        return get(id);
    }

    /**
     * A preview (plan §AD.25, `openvibe-link preview <dir>`): an owner-only share of a folder this computer serves, for a
     * check or a reviewer to open, closed by the expiry sweep after `expires_in` seconds (5 minutes to a day, 2 hours
     * when not said). At most five open at once per computer; its address is p<6 letters>--<computer>.
     */
    async function createPreview({ node, owner, name, port, expires_in = 7200 }) {
        if (!/^lnk_[0-9A-HJKMNP-TV-Z]{26}$/.test(String(node || '')) || !/^usr_[0-9A-HJKMNP-TV-Z]{26}$/.test(String(owner || '')) ||
            !Number.isInteger(port) || port < 1 || port > 65535) throw new ShareError(422, 'preview.invalid', 'Invalid computer or port');
        const ttl = Math.min(24 * 3600, Math.max(300, Number.isFinite(Number(expires_in)) && Number(expires_in) > 0 ? Math.floor(Number(expires_in)) : 7200));
        const open = Number(await db.value("SELECT count(*) FROM shares WHERE node_id = $1 AND link_preview AND status = 'active'", [node]));
        if (open >= 5) throw new ShareError(429, 'preview.too_many', 'This computer already has five previews open: close one first.');
        const handle = node.slice(4).toLowerCase();
        const label = `p${crypto.randomBytes(4).toString('hex').slice(0, 6)}`;
        const host = hostFor(label, handle, domain);
        if (!host) throw new ShareError(422, 'preview.invalid', 'No address for this computer');
        const id = s.newId('shr');
        const hash = sha256(crypto.randomBytes(32).toString('hex'));
        // A label drawn again at an address OpenVibe closed after a report does not bring that address back.
        await insertShare(host, 'That preview address was closed after a report. Ask for the preview again.',
            `INSERT INTO shares(id, owner_subject, owner_username, label, host, local_port, mode,
            key_prefix, key_hash, node_id, node_name, link_preview, expires_at) VALUES ($1,$2,$3,$4,$5,$6,'owner','',$7,$8,$9,true, now() + make_interval(secs => $10))`,
        [id, owner, handle, label, host, port, hash, node, String(name || 'My computer').slice(0, 100), ttl]);
        return get(id);
    }

    async function createParty({ party, owner, username, node, port }) {
        if (!/^party-[a-f0-9]{8}$/.test(String(party || '')) || !/^usr_[0-9A-HJKMNP-TV-Z]{26}$/.test(String(owner || '')) ||
            !/^lnk_[0-9A-HJKMNP-TV-Z]{26}$/.test(String(node || ''))) throw new ShareError(422, 'party.invalid', 'Invalid party or machine');
        const existing = await db.maybe("SELECT * FROM shares WHERE party_slug = $1 AND status = 'active'", [party]);
        if (existing) {
            const current = view(existing);
            if (current.owner_subject !== owner || !current.node || current.node.id !== node || current.local_port !== port)
                throw new ShareError(409, 'party.in_use', 'This party is already hosted elsewhere');
            return current;
        }
        const acting = { subject: owner, username, role: 'admin' };
        const { share } = await create(acting, { label: party, port, mode: 'named', named: [], expires_in: 86400, note: 'Shared party computer' });
        try {
            await bindNode(acting, share.id, { id: node, name: 'Party host' });
            await db.exec('UPDATE shares SET party_slug = $2 WHERE id = $1', [share.id, party]);
            return get(share.id);
        } catch (err) {
            await revoke(acting, share.id);
            throw err;
        }
    }

    async function partyMembers(share, node, members) {
        if (!share || !share.party_slug || !share.node || share.node.id !== node || share.status !== 'active')
            throw new ShareError(404, 'party.not_found', 'No such party share');
        const named = normalizeNamed(members);
        const ownerLabel = String(share.owner_username).toLowerCase();
        const recipients = named.filter((name) => name !== ownerLabel);
        const bound = await bindRecipients(recipients, share[BINDINGS]);
        if (JSON.stringify(named) !== JSON.stringify(share.named) || !sameBindings(bound, share[BINDINGS])) {
            const changed = await db.exec("UPDATE shares SET named = $2::jsonb, named_subjects = $3::jsonb, policy_version = policy_version + 1, updated_at = now() WHERE id = $1 AND policy_version = $4 AND status = 'active'",
                [share.id, JSON.stringify(named), JSON.stringify(bound), share.policy_version]);
            if (!changed) throw new ShareError(409, 'share.policy_changed', 'This policy changed. Retry the member update.');
        }
        return get(share.id);
    }

    async function closeParty(share, node) {
        if (!share || !share.party_slug || !share.node || share.node.id !== node) throw new ShareError(404, 'party.not_found', 'No such party share');
        return revoke({ subject: share.owner_subject }, share.id);
    }

    /**
     * A share just closed (its owner, its deadline, a report). The closing statement itself already let its webhook
     * payloads go (migrations/0022_hook_close.sql); this drops the payload-free rows no answer is coming for any more,
     * now rather than at the next sweep. The share is closed either way: a failure here is a warning, and the sweep is
     * the backstop for those rows.
     */
    async function closed(shareId) {
        if (!onClose) return;
        try { await onClose(shareId); } catch (err) { log.warn('[OpenVibe.Connect] a closed share\'s waiting webhooks are left to the sweep:', err && err.message); }
    }

    async function revoke(owner, id) {
        const share = await owned(owner, id);
        // Closing again lets go again: if the first close's let-go failed, the owner's retry finishes it then.
        if (share.status === 'revoked') { await closed(share.id); return share; }
        await db.exec("UPDATE shares SET status = 'revoked', revoked_at = now(), updated_at = now(), policy_version = policy_version + 1 WHERE id = $1", [share.id]);
        await closed(share.id);
        return get(share.id);
    }

    // ── Reports (CON-9 v0) ──────────────────────────────────────────────────────────────────────────────────────
    /** Anyone reports a share by its address. Returns { id, share }. */
    async function report({ host, reason, details, reporter = null }) {
        const parsed = parseHost(String(host || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, ''), domains);
        const share = parsed ? await byHost(parsed.host) : null;
        if (!share) throw new ShareError(404, 'share.not_found', 'There is no share at that address. Check it, or paste the whole address.');
        if (!REPORT_REASONS[reason]) throw new ShareError(422, 'report.invalid_reason', 'Pick what the report is about.');
        const text = String(details || '').trim().slice(0, 2000);
        const id = `rpt_${crypto.randomBytes(12).toString('base64url')}`;
        await db.exec('INSERT INTO share_reports (id, share_id, host, reason, details, reporter_subject) VALUES ($1, $2, $3, $4, $5, $6)',
            [id, share.id, share.host, reason, text || null, reporter || null]);
        return { id, share };
    }
    /**
     * Who closed each report's address, as staff need to decide (the row served there now: an open one, else the
     * newest): 'open'; 'report' (OpenVibe closed it after a report and that close stands); 'report_overturned'
     * (OpenVibe closed it after a report, then every report on it was dismissed); 'expired' (its time ran out);
     * 'owner' (its owner, or the party that made it, closed it). Staff close an open one and keep closed only the two
     * OpenVibe made; an expired or owner-closed one is never blamed on a report.
     * A close the release before this one overturned left no mark on the row: a close on record for a report on that
     * very row (its history, or the report's own state) still says OpenVibe made it. → host → { current, closed_by, ids }
     */
    async function addresses(t, reports) {
        const hosts = [...new Set(reports.flatMap((r) => hostsOf(r.host)))];
        const rows = await t.many(`SELECT id, host, status, closed_reason, expires_at, revoked_at, created_at FROM shares
                                    WHERE host = ANY($1::text[]) OR id = ANY($2::text[]) ORDER BY created_at DESC, id DESC`, [hosts, [...new Set(reports.map((r) => r.share_id))]]);
        const ours = new Set((await t.many(`SELECT DISTINCT r.share_id FROM share_reports r
                                             WHERE r.share_id = ANY($1::text[]) AND (r.status = 'closed_share' OR EXISTS (
                                                   SELECT 1 FROM share_report_decisions d WHERE d.report_id = r.id AND d.action = 'closed_share'))`,
        [rows.map((x) => x.id)])).map((x) => x.share_id));
        const groups = new Map();
        for (const row of rows) {
            const key = addressKey(row.host);
            if (!groups.has(key)) groups.set(key, []);
            groups.get(key).push(row);
        }
        return (host) => {
            const all = groups.get(addressKey(host)) || [];
            const current = all.find((x) => x.status === 'active') || all[0] || null;
            if (!current) return null;
            const closedBy = current.status === 'active' ? 'open'
                : current.closed_reason === 'report' ? 'report'
                    : current.closed_reason === 'report_overturned' || ours.has(current.id) ? 'report_overturned'
                        : current.expires_at && current.revoked_at && new Date(current.revoked_at) >= new Date(current.expires_at) ? 'expired'
                            : 'owner';
            return { current, closed_by: closedBy, ids: all.map((x) => x.id) };
        };
    }
    /** An address as staff type it (the whole URL too) → its host, or null. */
    function addressOf(input) {
        const parsed = parseHost(String(input || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/[/?#].*$/, ''), domains);
        return parsed ? `${parsed.label}--${parsed.handle}.${domain}` : null;
    }
    const onAddress = (n) => `(r.host = ANY($${n}::text[]) OR r.share_id IN (SELECT id FROM shares WHERE host = ANY($${n}::text[])))`;
    /**
     * The open reports, newest first, with their share's owner, its address's state (closed_by, above) and the share
     * served there now (staff only; the route checks). `host`: only the reports on that address.
     */
    async function openReports({ host = null } = {}) {
        const reports = await db.many(`SELECT r.id, r.share_id, r.host, r.reason, r.details, r.created_at, r.reporter_subject IS NOT NULL AS signed_in,
                               s.owner_username, s.status AS share_status, s.mode, s.closed_reason,
                               (SELECT count(*)::int FROM share_reports x WHERE x.share_id = r.share_id AND x.status = 'open') AS open_for_share
                          FROM share_reports r JOIN shares s ON s.id = r.share_id
                         WHERE r.status = 'open' ${host ? `AND ${onAddress(1)}` : ''} ORDER BY r.created_at DESC LIMIT 200`, host ? [hostsOf(host)] : []);
        if (!reports.length) return reports;
        const at = await addresses(db, reports);
        return reports.map((r) => {
            const a = at(r.host);
            return { ...r, closed_by: a ? a.closed_by : (r.share_status === 'active' ? 'open' : 'owner'), share_status: a ? a.current.status : r.share_status };
        });
    }
    /**
     * Decisions, latest first, so staff can reopen one when someone writes in (staff only; the route checks): the
     * last 50, or with `host` every one on that address (up to 500), however long ago it was decided.
     */
    async function decidedReports({ host = null } = {}) {
        return db.many(`SELECT r.id, r.host, r.reason, r.status, r.handled_at, s.owner_username, s.status AS share_status
                          FROM share_reports r JOIN shares s ON s.id = r.share_id
                         WHERE r.status <> 'open' AND r.handled_at IS NOT NULL ${host ? `AND ${onAddress(1)}` : ''}
                         ORDER BY r.handled_at DESC LIMIT ${host ? 500 : 50}`, host ? [hostsOf(host)] : []);
    }
    /**
     * One decision on reports, kept (plan 111): `update` changes the reports (its $1 is the staff subject, $2 their
     * name, its own values start at $3) and RETURNs their ids, and each changed report gets a row in its history in
     * the same statement. A report the update did not change (decided a moment before by someone else) gets none.
     * The decision it replaces is kept first when its history lacks it: the release before this one runs on the same
     * schema (the migration only expands) and decides without a row, so a reopen or a close over it would otherwise
     * wipe out who decided. `was` reads the reports as they were before this statement (one snapshot), and a decision
     * this code made has its row at exactly its handled_at (one now() for the update and the insert).
     * Returns how many reports changed.
     */
    function decide(t, action, staff, update, values) {
        if (!DECISIONS.has(action)) throw new Error(`not a report decision: ${action}`);
        return t.exec(`WITH changed AS (${update}),
                             was AS (SELECT o.id, o.status, o.handled_by, o.handled_at FROM share_reports o JOIN changed c ON c.id = o.id),
                             kept AS (INSERT INTO share_report_decisions (report_id, action, decided_by, decided_at)
                                      SELECT w.id, w.status, w.handled_by, w.handled_at FROM was w
                                       WHERE w.status IN ('closed_share', 'dismissed') AND w.handled_at IS NOT NULL
                                         AND NOT EXISTS (SELECT 1 FROM share_report_decisions d
                                                          WHERE d.report_id = w.id AND d.action = w.status AND d.decided_at = w.handled_at))
                        INSERT INTO share_report_decisions (report_id, action, decided_by, decided_name)
                        SELECT id, '${action}', $1, $2::text FROM changed`, [staff.subject, staff.username ? String(staff.username).slice(0, 64) : null, ...values]);
    }
    /** Each report's decisions, oldest first (staff only; the route checks): { [report_id]: [{ action, decided_name, decided_at }] }. */
    async function reportHistory(reportIds) {
        const ids = [...new Set((reportIds || []).map(String))];
        if (!ids.length) return {};
        const rows = await db.many(`SELECT report_id, action, decided_name, decided_at FROM share_report_decisions
                                     WHERE report_id = ANY($1::text[]) ORDER BY decided_at, id`, [ids]);
        const out = {};
        for (const row of rows) (out[row.report_id] = out[row.report_id] || []).push({ action: row.action, decided_name: row.decided_name, decided_at: row.decided_at });
        return out;
    }
    const NOT_OURS = {
        owner: 'Its owner closed this share; OpenVibe did not. There is nothing to keep closed: dismiss the report, or close the share if it is opened again.',
        expired: 'This share ended at its time; OpenVibe did not close it. There is nothing to keep closed: dismiss the report, or close the share if it is opened again.',
    };
    /**
     * Staff act on a report: 'close' closes its address (the share served there now, whichever row the report was
     * filed on, and settles every open report on the address); 'dismiss' settles one; 'reopen' puts a decided one
     * back in the queue. Each runs in one transaction under the address lock, so a failure leaves nothing half done
     * and two decisions (or a decision and a new share) on one address take turns. Returns { action, share, ended }:
     * `ended` are the shares this close stopped, whose computers the caller lets go.
     */
    async function handleReport(staff, id, action) {
        if (!isStaff(staff)) throw new ShareError(403, 'report.staff_only', 'Only OpenVibe staff handle reports.');
        if (!['close', 'dismiss', 'reopen'].includes(action)) throw new ShareError(422, 'report.invalid_action', 'Close the share, dismiss the report or reopen a decision.');
        const found = await db.maybe('SELECT host FROM share_reports WHERE id = $1', [String(id || '')]);
        if (!found) throw new ShareError(404, 'report.not_found', 'No such report.');
        const out = await s.tx(async (t) => {
            await lockAddress(t, found.host);
            // Read again under the lock: the queue the click came from may be older than another decision.
            const r = await t.maybe('SELECT * FROM share_reports WHERE id = $1', [String(id)]);
            if (!r) throw new ShareError(404, 'report.not_found', 'No such report.');
            const at = (await addresses(t, [r]))(r.host);
            const ids = at.ids;
            if (action === 'close') {
                if (at.closed_by === 'owner' || at.closed_by === 'expired') throw new ShareError(409, 'report.not_closed_by_openvibe', NOT_OURS[at.closed_by]);
                const ended = at.closed_by !== 'open' ? [] : await t.many(`UPDATE shares SET status = 'revoked', revoked_at = now(), updated_at = now(), closed_reason = 'report',
                                  policy_version = policy_version + 1 WHERE id = ANY($1::text[]) AND status = 'active' RETURNING id, host`, [ids]);
                // Every open report on the address is settled by it, and the report it acts on even if someone
                // dismissed it a moment before (a stale queue): a close with no report behind it could not be
                // reopened, and a later dismissal would undo it.
                await decide(t, 'closed_share', staff, `UPDATE share_reports SET status = 'closed_share', handled_by = $1, handled_at = now()
                            WHERE share_id = ANY($3::text[]) AND (status = 'open' OR (id = $4 AND status = 'dismissed')) RETURNING id`, [ids, r.id]);
                // An OpenVibe close looked at again (standing, or overturned) is upheld: the address says why again
                // and its owner cannot make it again.
                await t.exec(`UPDATE shares SET closed_reason = 'report', updated_at = now()
                               WHERE id = $1 AND status <> 'active' AND closed_reason IS DISTINCT FROM 'report'`, [at.current.id]);
                return { share: at.current.id, ended };
            }
            if (action === 'dismiss') {
                await decide(t, 'dismissed', staff, `UPDATE share_reports SET status = 'dismissed', handled_by = $1, handled_at = now() WHERE id = $3 AND status = 'open' RETURNING id`, [r.id]);
                // A close that was reopened and then dismissed is overturned: once no report on the address is open
                // or upheld, it stops saying it was closed after a report. The share stays closed; its owner opens it.
                // The row keeps that OpenVibe closed it, so staff can still uphold the close and nobody else can.
                await t.exec(`UPDATE shares SET closed_reason = 'report_overturned', updated_at = now() WHERE id = ANY($1::text[]) AND closed_reason = 'report'
                                 AND NOT EXISTS (SELECT 1 FROM share_reports WHERE share_id = ANY($1::text[]) AND status IN ('open', 'closed_share'))`, [ids]);
                return { share: at.current.id, ended: [] };
            }
            // Someone writes in about a decision: it goes back in the queue. A close reopens every report it settled
            // (they were decided together); the share itself stays closed until staff dismiss them all.
            if (r.status === 'open') throw new ShareError(409, 'report.open', 'That report is open already.');
            // The decision in force is emptied; who decided it, and who reopened it, stay in its history.
            const n = r.status === 'closed_share'
                ? await decide(t, 'reopened', staff, `UPDATE share_reports SET status = 'open', handled_by = NULL, handled_at = NULL WHERE share_id = ANY($3::text[]) AND status = 'closed_share' RETURNING id`, [ids])
                : await decide(t, 'reopened', staff, `UPDATE share_reports SET status = 'open', handled_by = NULL, handled_at = NULL WHERE id = $3 AND status = 'dismissed' RETURNING id`, [r.id]);
            if (!n) throw new ShareError(409, 'report.changed', 'That report changed. Look at the list again.');
            return { share: at.current.id, ended: [] };
        });
        // After the commit: what waited on the shares this close stopped is let go (a failure there is the sweep's).
        for (const x of out.ended) await closed(x.id);
        return { action, share: await get(out.share), ended: out.ended.map((x) => ({ id: x.id, host: x.host })) };
    }

    // ── "Tell me when it's back" (CON-17) ───────────────────────────────────────────────────────────────────────
    /** A person asks to be told when the share's computer connects again (at most 500 waiting per share). */
    async function addWaiter(shareId, subject) {
        const n = Number((await db.maybe('SELECT count(*)::int AS n FROM share_waiters WHERE share_id = $1', [shareId]) || {}).n || 0);
        if (n >= 500) return false;
        await db.exec('INSERT INTO share_waiters (share_id, subject) VALUES ($1, $2) ON CONFLICT DO NOTHING', [shareId, subject]);
        return true;
    }
    /** Everyone waiting on a share, taken off the list at once (each is told once). */
    async function takeWaiters(shareId) {
        return (await db.many('DELETE FROM share_waiters WHERE share_id = $1 RETURNING subject', [shareId])).map((r) => r.subject);
    }

    /**
     * Close every share whose time is up (the sweep in app.js); returns them. ended(share) lets each one's computer go
     * as soon as they are closed, before any of their webhooks is let go: the close never waits on that cleanup, and a
     * failure in one share's cleanup touches no other.
     */
    async function expireDue({ ended = null } = {}) {
        const due = await db.many(
            `UPDATE shares SET status = 'revoked', revoked_at = now(), updated_at = now(), policy_version = policy_version + 1
              WHERE status = 'active' AND expires_at IS NOT NULL AND expires_at <= now() RETURNING id, host`,
        );
        if (ended) {
            for (const r of due) {
                try { ended(r); } catch (err) { log.warn('[OpenVibe.Connect] an ended share\'s computer was not let go here:', err && err.message); }
            }
        }
        for (const r of due) await closed(r.id);
        return due;
    }

    /**
     * Milliseconds until the earliest deadline of an open share, by the database's clock (the one expireDue closes by);
     * null when no open share has one. The sweep in app.js runs again at that moment, so a share closes on time.
     */
    async function nextDeadlineIn() {
        const r = await db.maybe(`SELECT (EXTRACT(EPOCH FROM (min(expires_at) - now())) * 1000)::float8 AS ms
                                    FROM shares WHERE status = 'active' AND expires_at IS NOT NULL`);
        return r && r.ms != null ? Number(r.ms) : null;
    }

    async function touchConnected(id) { await db.exec('UPDATE shares SET last_connected_at = now() WHERE id = $1', [id]); }

    /** Flush counters gathered in memory: { [shareId]: { requests, bytesIn, bytesOut, visits: { [subject]: { username, requests, denied } } } } */
    async function flushCounters(counters, day) {
        for (const [id, c] of Object.entries(counters)) {
            await db.exec(
                `UPDATE shares SET requests = requests + $2, bytes_in = bytes_in + $3, bytes_out = bytes_out + $4,
                        last_visit_at = CASE WHEN $2 > 0 THEN now() ELSE last_visit_at END WHERE id = $1`,
                [id, c.requests, c.bytesIn, c.bytesOut],
            );
            for (const [subject, v] of Object.entries(c.visits || {})) {
                await db.exec(
                    `INSERT INTO share_visits (share_id, day, subject, username, requests, denied, last_at) VALUES ($1, $2, $3, $4, $5, $6, now())
                     ON CONFLICT (share_id, day, subject) DO UPDATE SET requests = share_visits.requests + EXCLUDED.requests,
                        denied = share_visits.denied + EXCLUDED.denied, username = COALESCE(EXCLUDED.username, share_visits.username), last_at = now()`,
                    [id, day, subject, v.username || null, v.requests || 0, v.denied || 0],
                );
            }
        }
    }

    async function visits(id, { days = 7 } = {}) {
        const rows = await db.many(
            `SELECT subject, max(username) AS username, sum(requests)::int AS requests, sum(denied)::int AS denied, max(last_at) AS last_at
               FROM share_visits WHERE share_id = $1 AND day >= (current_date - $2::int) GROUP BY subject ORDER BY max(last_at) DESC LIMIT 50`,
            [id, days],
        );
        return rows.map((r) => ({ subject: r.subject, username: r.username, requests: r.requests, denied: r.denied, last_at: iso(r.last_at) }));
    }

    /** Is this person let in by the share's policy? */
    function allows(share, viewer) {
        if (!share || share.status !== 'active' || !viewer || !viewer.subject) return false;
        if (viewer.subject === share.owner_subject) return true;
        if (share.mode === 'signin') return true;
        if (share.mode === 'named') return Object.values(share[BINDINGS] || {}).includes(viewer.subject);
        return false;
    }

    return { create, createEgress, createPreview, createParty, partyMembers, closeParty, list, get, byHost, byKey, byNode, bindNode, setPolicy, rotateKey, revoke, expireDue, nextDeadlineIn, report, openReports, decidedReports, reportHistory, handleReport, addressOf, addWaiter, takeWaiters, touchConnected, flushCounters, visits, allows, view, domain };
}

function iso(v) {
    if (!v) return null;
    const d = v instanceof Date ? v : new Date(v);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

module.exports = { offlineSite, createShares, ShareError, isStaff, REPORT_REASONS, hostFor, parseHost, handleOf, normalizeNamed, LABEL_RE, MODES, RESERVED_LABELS, sha256 };
