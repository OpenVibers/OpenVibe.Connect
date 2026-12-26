'use strict';

/**
 * Account export and deletion → Connect (ADR-033; openvibe-sdk/account-data). A person owns their shares and their own
 * visits to other people's shares (one row per share and day: a count, never a path or an address).
 *
 * Erasing deletes both: the shares go (and with them their visit rows, ON DELETE CASCADE), so their addresses answer
 * "no share here" and a connected computer can no longer serve them. The export leaves out key_hash: it is the
 * hash of a random key, nothing a person can use, and it is not theirs to carry elsewhere.
 */
const { createAccountData, TOPICS } = require('openvibe-sdk/account-data');

const TABLES = [
    { table: 'share_visits', subject: 'subject', value: (usr) => usr, file: 'visits.json', erase: 'delete' },
    // "Tell me when it's back" (CON-17): the shares a person waits on, until told.
    { table: 'share_waiters', subject: 'subject', value: (usr) => usr, file: 'waiting.json', erase: 'delete' },
    // Reports a person made (CON-9): exported; on erasure the report stays (a share may have been closed on it) and
    // the account is taken off it.
    { table: 'share_reports', subject: 'reporter_subject', value: (usr) => usr, file: 'reports.json', erase: { anonymize: {} },
        columns: ['id', 'host', 'reason', 'details', 'status', 'created_at'] },
    // Decisions a member of staff made on reports (plan 111): exported; on erasure the decision stays in the report's
    // history (a share may be closed on it) and their account and username are taken off it.
    { table: 'share_report_decisions', subject: 'decided_by', value: (usr) => usr, file: 'report-decisions.json', erase: { anonymize: { decided_name: null } },
        columns: ['report_id', 'action', 'decided_at'], order: 'decided_at' },
    // The decision in force on a report names who on staff made it (handled_by): taken off with the history above, or
    // the anonymized history row is theirs again by its report and time. The decision stays; it is exported above.
    { table: 'share_reports', subject: 'handled_by', value: (usr) => usr, file: null, erase: { anonymize: {} }, kind: 'share_report_handlers' },
    // The delivery log of a person's webhook addresses (CON-15): method, path and the app's answer, never a body.
    { table: 'hook_deliveries', subject: 'owner_subject', value: (usr) => usr, file: 'webhook-deliveries.json', erase: 'delete',
        columns: ['id', 'share_id', 'hook_id', 'request_id', 'event_id', 'method', 'path', 'status', 'error', 'received_at', 'delivered_at', 'created_at'] },
    // Webhook addresses on a person's shares (CON-15). Their waiting webhooks (hook_requests) go with them, and with
    // the shares (ON DELETE CASCADE); the export names the addresses and their counts, never a webhook's body.
    { table: 'share_hooks', subject: 'owner_subject', value: (usr) => usr, file: 'webhooks.json', erase: 'delete',
        columns: ['id', 'share_id', 'label', 'local_path', 'status', 'created_at', 'removed_at', 'received', 'delivered', 'last_received_at', 'last_delivered_at', 'last_status'] },
    // API keys on a person's shares (CON-16): the export names each key, its start and its rate, never its hash.
    { table: 'share_api_keys', subject: 'owner_subject', value: (usr) => usr, file: 'api-keys.json', erase: 'delete',
        columns: ['id', 'share_id', 'name', 'key_prefix', 'per_minute', 'per_day', 'created_at', 'last_used_at', 'revoked_at'] },
    // MCP clients a person signed in to shares (CON-16 OAuth): which app, which share, when; never a token or its hash.
    // Erasing deletes them, so those apps are signed out of every share at once.
    { table: 'share_oauth_tokens', subject: 'subject', value: (usr) => usr, file: 'mcp-sign-ins.json', erase: 'delete',
        columns: ['id', 'share_id', 'client_id', 'username', 'created_at', 'last_used_at', 'revoked_at'] },
    {
        table: 'shares', subject: 'owner_subject', value: (usr) => usr, file: 'shares.json', erase: 'delete',
        columns: ['id', 'owner_username', 'label', 'host', 'local_port', 'mode', 'named', 'status', 'policy_version', 'key_prefix', 'note',
            'node_id', 'node_name', 'created_at', 'updated_at', 'revoked_at', 'last_connected_at', 'last_visit_at', 'requests', 'bytes_in', 'bytes_out'],
    },
];

function create({ db, log = console } = {}) {
    return createAccountData({
        db,
        service: 'connect',
        tables: TABLES,
        note: 'Your shares on OpenVibe Connect, their webhook addresses, and your visits to other people\'s shares. Connect never stores what passed through a share; a webhook to one of your addresses is kept only until your computer takes it, at most 72 hours.',
        log,
    });
}

module.exports = { create, TABLES, TOPICS };
