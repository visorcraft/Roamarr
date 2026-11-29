import { error, json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { requireUser } from '$lib/server/auth';
import { getSettings } from '$lib/server/settings';
import { getEmailProcessingConfig, normalizeMailSecurity, parseOptionalPort, pollUserInbox, saveEmailProcessingConfig, type EmailProcessingPatch } from '$lib/server/emailProcessing';
import { sendMail } from '$lib/server/notify';
import { checkRateLimit } from '$lib/server/rateLimit';
import { logAudit } from '$lib/server/audit';

const text = (value: unknown) => typeof value === 'string' && value.trim() ? value.trim() : null;

function mobileSecret(values: Record<string, unknown>, key: string, clearKey: string): string | null | undefined {
	const value = values[key];
	if (values[clearKey] === true || value === null) return null;
	if (typeof value === 'string' && value.trim() !== '' && value !== '********') return value;
	return undefined;
}

export const GET: RequestHandler = ({ locals }) => {
	const user = requireUser(locals), settings = getSettings();
	return json({ config: getEmailProcessingConfig(user.id), allowUserImap: settings.allowUserImap, allowUserSmtp: settings.allowUserSmtp, allowUserParsingProviders: settings.allowUserParsingProviders });
};

export const PATCH: RequestHandler = async ({ locals, request }) => {
	const user = requireUser(locals), values = await request.json().catch(() => { throw error(400, 'Invalid JSON'); }) as Record<string, unknown>;
	if (!values || typeof values !== 'object' || Array.isArray(values)) throw error(400, 'Invalid JSON');
	const section = String(values.section ?? ''), settings = getSettings();
	if (!['inbound', 'parsing', 'sender'].includes(section)) return json({ error: 'Invalid email settings section' }, { status: 400 });
	if ((section === 'inbound' && !settings.allowUserImap) || (section === 'sender' && !settings.allowUserSmtp) || (section === 'parsing' && !settings.allowUserParsingProviders)) return json({ error: 'This setting is disabled by the administrator' }, { status: 403 });
	const old = getEmailProcessingConfig(user.id);
	try {
		const patch: EmailProcessingPatch = {
			enabled: section === 'inbound' && values.enabled !== undefined ? values.enabled === true : old?.enabled ?? false,
			imapHost: section === 'inbound' && values.imapHost !== undefined ? text(values.imapHost) : old?.imapHost ?? null,
			imapPort: section === 'inbound' && values.imapPort !== undefined ? parseOptionalPort(values.imapPort) : old?.imapPort ?? null,
			imapSecurity: section === 'inbound' && values.imapSecurity !== undefined ? normalizeMailSecurity(values.imapSecurity, 'ssl/tls') : old?.imapSecurity ?? 'ssl/tls',
			imapUsername: section === 'inbound' && values.imapUsername !== undefined ? text(values.imapUsername) : old?.imapUsername ?? null,
			imapPassword: section === 'inbound' ? mobileSecret(values, 'imapPassword', 'clearImapPassword') : undefined,
			imapMailbox: section === 'inbound' && values.imapMailbox !== undefined ? text(values.imapMailbox) ?? 'INBOX' : old?.imapMailbox ?? 'INBOX',
			useImapForSmtp: section === 'sender' ? values.useImapForSmtp === true : old?.useImapForSmtp ?? true,
			smtpHost: section === 'sender' ? text(values.smtpHost) : old?.smtpHost ?? null,
			smtpPort: section === 'sender' ? parseOptionalPort(values.smtpPort) : old?.smtpPort ?? null,
			smtpSecurity: section === 'sender' ? normalizeMailSecurity(values.smtpSecurity, 'starttls') : old?.smtpSecurity ?? 'starttls',
			smtpUsername: section === 'sender' ? text(values.smtpUsername) : old?.smtpUsername ?? null,
			smtpPassword: section === 'sender' ? mobileSecret(values, 'smtpPassword', 'clearSmtpPassword') : undefined,
			smtpFrom: section === 'sender' ? text(values.smtpFrom) : old?.smtpFrom ?? null,
			aiEnabled: section === 'parsing' ? values.aiEnabled === true : old?.aiEnabled ?? false,
			aiBaseUrl: section === 'parsing' ? text(values.aiBaseUrl) : old?.aiBaseUrl ?? null,
			aiModel: section === 'parsing' ? text(values.aiModel) : old?.aiModel ?? null,
			aiToken: section === 'parsing' ? mobileSecret(values, 'aiToken', 'clearAiToken') : undefined,
			aiTokenUrl: section === 'parsing' ? text(values.aiTokenUrl) : old?.aiTokenUrl ?? null,
			aiClientId: section === 'parsing' ? text(values.aiClientId) : old?.aiClientId ?? null,
			aiClientSecret: section === 'parsing' ? mobileSecret(values, 'aiClientSecret', 'clearAiClientSecret') : undefined,
			aiScope: section === 'parsing' ? text(values.aiScope) : old?.aiScope ?? null
		};
		const imapPasswordPresent = patch.imapPassword === undefined ? !!old?.imapPasswordSet : !!patch.imapPassword;
		if (patch.enabled && (!patch.imapHost || !patch.imapUsername || !imapPasswordPresent)) throw new Error('IMAP host, username, and password are required');
		if (patch.aiEnabled && (!patch.aiBaseUrl || !patch.aiModel)) throw new Error('AI base URL and model are required');
		const mode = String(values.aiAuthMode ?? (patch.aiTokenUrl ? 'oauth' : 'token'));
		if (section === 'parsing' && mode !== 'token' && mode !== 'oauth') throw new Error('Invalid parsing authentication method');
		const aiTokenPresent = patch.aiToken === undefined ? !!old?.aiTokenSet : !!patch.aiToken;
		const aiClientSecretPresent = patch.aiClientSecret === undefined ? !!old?.aiClientSecretSet : !!patch.aiClientSecret;
		if (section === 'parsing' && patch.aiEnabled && mode === 'token' && !aiTokenPresent) throw new Error('API/subscription key is required');
		if (section === 'parsing' && patch.aiEnabled && mode === 'oauth' && (!patch.aiTokenUrl || !patch.aiClientId || !aiClientSecretPresent)) throw new Error('OAuth requires token URL, client ID, and client secret');
		const config = saveEmailProcessingConfig(user.id, patch);
		logAudit(user.id, 'email_processing_update', 'user', user.id, { section });
		return json({ config });
	} catch (err) { return json({ error: err instanceof Error ? err.message : 'Invalid settings' }, { status: 400 }); }
};

export const POST: RequestHandler = async ({ locals, request, getClientAddress }) => {
	const user = requireUser(locals), body = await request.json().catch(() => { throw error(400, 'Invalid JSON'); }) as Record<string, unknown>;
	if (!body || typeof body !== 'object' || Array.isArray(body)) throw error(400, 'Invalid JSON');
	const action = typeof body.action === 'string' ? body.action : '';
	const bucket = action === 'poll' ? 'mobile_email_poll' : action === 'test' ? 'mobile_email_test' : 'mobile_email_invalid';
	const limit = checkRateLimit(getClientAddress(), bucket);
	if (!limit.allowed) return json({ error: 'Too many attempts. Try again later.' }, { status: 429 });
	if (action === 'poll') {
		if (!getSettings().allowUserImap) return json({ error: 'Per-user IMAP is disabled by the administrator.' }, { status: 403 });
		return json(await pollUserInbox(user.id));
	}
	if (action === 'test') return json({ sent: await sendMail(user.email, { title: 'Roamarr email test', body: 'Your notification email settings work.' }, user.id) });
	return json({ error: 'Unknown action' }, { status: 400 });
};
