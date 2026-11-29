import { beforeEach, expect, test, vi } from 'vitest';
import { simpleParser, type ParsedMail } from 'mailparser';

const context = vi.hoisted(() => ({ kit: null as never }));
const sentMail = vi.hoisted(() => [] as Array<Record<string, unknown>>);
vi.mock('./db', async () => {
	const { freshDb } = await import('../../../tests/helpers');
	Object.assign(context, freshDb());
	return context;
});
vi.mock('nodemailer', () => ({
	default: {
		createTransport: () => ({
			sendMail: async (message: Record<string, unknown>) => { sentMail.push(message); },
			close: () => undefined
		})
	}
}));

import { buildEmailIngestionReply, clearAiTokenCacheForTests, findUserForEmailSender, getEmailProcessingConfig, matchTrip, MAX_AI_JSON_CHARS, MAX_AI_RESPONSE_BYTES, normalizeMailSecurity, parseAiJson, parseEmailForUser, parseMailSecurityStrict, parseOptionalPort, parseTravelEmailLocal, processInboxMessage, saveEmailProcessingConfig, shouldReplyToSender } from './emailProcessing';
import { sendMail } from './notify';
import { updateSettings } from './settings';
import { encrypt } from './crypto';
import { emailIngestions, userEmailProcessingConfigs, users } from './db/mongrelSchema';
import { makeTrip, makeUser } from '../../../tests/helpers';
import { listSegmentsForTrip } from './repositories/segmentsRepo';
import * as tripsRepo from './repositories/tripsRepo';
import type { KitDatabase } from '@visorcraft/mongreldb-kit';

const db = () => (context as { kit: KitDatabase }).kit;

beforeEach(() => {
	clearAiTokenCacheForTests();
	db().deleteFrom(userEmailProcessingConfigs).executeSync();
	sentMail.length = 0;
});

test('local parser extracts a dated flight and matches an overlapping trip', () => {
	const user = makeUser(db(), { email: 'mail@example.com' });
	const trip = makeTrip(db(), user.id, { name: 'Tokyo', startDate: '2027-05-01', endDate: '2027-05-10' });
	const parsed = parseTravelEmailLocal('Flight confirmation to Tokyo', 'Departure: May 3, 2027 at 10:30 AM\nConfirmation: ABC123');
	expect(parsed).toMatchObject({ isTravel: true, type: 'flight', confirmationNumber: 'ABC123' });
	expect(matchTrip(user.id, parsed)?.id).toBe(trip.id);
});

test('email credentials are encrypted and only password presence is returned', () => {
	const user = makeUser(db(), { email: 'secure@example.com' });
	saveEmailProcessingConfig(user.id, {
		enabled: true, imapHost: 'imap.example.com', imapPort: 993, imapSecurity: 'ssl/tls',
		imapUsername: user.email, imapPassword: 'secret', imapMailbox: 'INBOX', useImapForSmtp: true,
		smtpHost: null, smtpPort: null, smtpSecurity: 'starttls', smtpUsername: null, smtpFrom: user.email,
		aiEnabled: false, aiBaseUrl: null, aiModel: null, aiTokenUrl: null, aiClientId: null, aiScope: null
	});
	expect(getEmailProcessingConfig(user.id)?.imapPasswordSet).toBe(true);
	expect(db().selectFrom(userEmailProcessingConfigs).executeSync()[0]!.imap_password).not.toBe('secret');
});

test('global AI parser is used when user provider is unavailable', async () => {
	const user = makeUser(db(), { email: 'global-ai@example.com' });
	updateSettings({ globalAiEnabled: true, globalAiBaseUrl: 'https://ai.example/v1', globalAiModel: 'travel', globalAiToken: encrypt('token') });
	vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ isTravel: true, tripName: 'Paris', type: 'flight', title: 'Flight', startAt: '2027-05-03T10:00:00Z' }) } }] }), { status: 200 }));
	await expect(parseEmailForUser(user.id, 'Flight', 'May 3, 2027')).resolves.toMatchObject({ tripName: 'Paris' });
});

test('OAuth client credentials exchange supplies the parser bearer token', async () => {
	const user = makeUser(db(), { email: 'oauth-ai@example.com' });
	updateSettings({ allowUserParsingProviders: true });
	saveEmailProcessingConfig(user.id, {
		enabled: false, imapHost: null, imapPort: null, imapSecurity: 'ssl/tls', imapUsername: null,
		imapMailbox: 'INBOX', useImapForSmtp: false, smtpHost: null, smtpPort: null,
		smtpSecurity: 'starttls', smtpUsername: null, smtpFrom: null, aiEnabled: true,
		aiBaseUrl: 'https://ai.example/v1', aiModel: 'travel', aiTokenUrl: 'https://auth.example/token',
		aiClientId: 'client', aiClientSecret: 'secret', aiScope: 'parse'
	});
	const fetchMock = vi.spyOn(globalThis, 'fetch')
		.mockResolvedValueOnce(new Response(JSON.stringify({ access_token: 'oauth-token' }), { status: 200 }))
		.mockResolvedValueOnce(new Response(JSON.stringify({ choices: [{ message: { content: '{"isTravel":true,"tripName":"Paris","type":"flight","title":"Flight","startAt":"2027-05-03T10:00:00Z"}' } }] }), { status: 200 }));
	await expect(parseEmailForUser(user.id, 'Flight', 'May 3, 2027')).resolves.toMatchObject({ tripName: 'Paris' });
	expect(fetchMock.mock.calls.at(-1)?.[1]?.headers).toMatchObject({ authorization: 'Bearer oauth-token' });
});

test('global inbox sender matching accepts enabled users only', () => {
	const user = makeUser(db(), { email: 'sender@example.com' });
	expect(findUserForEmailSender('SENDER@example.com')?.id).toBe(BigInt(user.id));
	expect(findUserForEmailSender('missing@example.com')).toBeNull();
});

test('ingestion replies explain each result and link to the trip', () => {
	const user = makeUser(db(), { email: 'reply@example.com' });
	const trip = makeTrip(db(), user.id, { name: 'Tokyo' });
	process.env.ORIGIN = 'https://roamarr.example.com/';
	expect(buildEmailIngestionReply({ tripId: trip.id, created: false })).toMatchObject({
		body: 'Roamarr added the travel item to "Tokyo".',
		link: `https://roamarr.example.com/trips/${trip.id}`,
		linkLabel: 'View Trip'
	});
	expect(buildEmailIngestionReply({ tripId: trip.id, created: true }).body).toContain('created "Tokyo"');
	expect(buildEmailIngestionReply(null).body).toContain('could not find travel details');
	expect(buildEmailIngestionReply(null, true).body).toContain('because an error occurred');
	delete process.env.ORIGIN;
});

test('AI parser accepts reasoning and fenced JSON', () => {
	expect(parseAiJson('<think>reasoning</think>\n```json\n{"isTravel":true,"tripName":"Paris","type":"flight","title":"Flight","startAt":"2027-05-03T10:00:00Z"}\n```')).toMatchObject({ tripName: 'Paris' });
});

test.runIf(!!process.env.MINIMAX)('MiniMax OpenAI-compatible parser works live', async () => {
	const user = makeUser(db(), { email: 'minimax-live@example.com' });
	updateSettings({ globalAiEnabled: true, globalAiBaseUrl: 'https://api.minimax.io/v1', globalAiModel: 'MiniMax-M2.7', globalAiToken: encrypt(process.env.MINIMAX!) });
	await expect(parseEmailForUser(user.id, 'Flight confirmation to Paris', 'Flight departure May 3, 2027 at 10:30 AM. Confirmation ABC123.')).resolves.toMatchObject({ isTravel: true, type: 'flight' });
}, 30_000);


test.each(['\n', '\r\n'])('local parser prefers table pickup and return dates over forwarded headers (%j)', (newline) => {
	const body = [
		'---------- Forwarded message ---------',
		'Date: Thu, Sep 24, 2026 at 3:29 PM',
		'Reservation Details', '', 'Pickup Location: Airport branch', '', 'Pickup Date & Time', '',
		'Sat, Oct 3 2026 9:00 AM', '', 'Return Location: Airport branch', '', 'Return Date & Time', '',
		'Mon, Oct 12 2026 9:00 AM'
	].join(newline);
	const parsed = parseTravelEmailLocal('Enterprise Rent-A-Car Confirmation', body);
	expect(parsed).toMatchObject({
		isTravel: true, type: 'rental_car',
		startAt: new Date('Oct 3 2026 9:00 AM').toISOString(),
		endAt: new Date('Oct 12 2026 9:00 AM').toISOString()
	});
});

test('local parser keeps same-line labelled dates ahead of forwarded headers', () => {
	const parsed = parseTravelEmailLocal('Hotel confirmation', 'Date: Sep 24 2026\nCheck-in: Oct 3 2026 3:00 PM\nCheck-out: Oct 12 2026 11:00 AM');
	expect(parsed.startAt).toBe(new Date('Oct 3 2026 3:00 PM').toISOString());
	expect(parsed.endAt).toBe(new Date('Oct 12 2026 11:00 AM').toISOString());
});

test('normalizeMailSecurity returns valid values and falls back otherwise', () => {
	expect(normalizeMailSecurity('none')).toBe('none');
	expect(normalizeMailSecurity('starttls')).toBe('starttls');
	expect(normalizeMailSecurity('ssl/tls')).toBe('ssl/tls');
	expect(normalizeMailSecurity('bogus')).toBe('ssl/tls');
	expect(normalizeMailSecurity('bogus', 'starttls')).toBe('starttls');
	expect(normalizeMailSecurity(null)).toBe('ssl/tls');
	expect(normalizeMailSecurity(undefined, 'none')).toBe('none');
	expect(normalizeMailSecurity('')).toBe('ssl/tls');
});

test('parseMailSecurityStrict returns fallback for empty values and valid values as-is', () => {
	expect(parseMailSecurityStrict(null, 'starttls')).toBe('starttls');
	expect(parseMailSecurityStrict(undefined, 'ssl/tls')).toBe('ssl/tls');
	expect(parseMailSecurityStrict('', 'none')).toBe('none');
	expect(parseMailSecurityStrict('none', 'starttls')).toBe('none');
	expect(parseMailSecurityStrict('starttls', 'ssl/tls')).toBe('starttls');
	expect(parseMailSecurityStrict('ssl/tls', 'none')).toBe('ssl/tls');
});

test('parseMailSecurityStrict throws on invalid values', () => {
	expect(() => parseMailSecurityStrict('bogus', 'starttls')).toThrow('Invalid transport security');
	expect(() => parseMailSecurityStrict(42, 'starttls')).toThrow('Invalid transport security');
});

test('parseOptionalPort returns null for empty values', () => {
	expect(parseOptionalPort(null)).toBeNull();
	expect(parseOptionalPort(undefined)).toBeNull();
	expect(parseOptionalPort('')).toBeNull();
	expect(parseOptionalPort('   ')).toBeNull();
});

test('parseOptionalPort parses integers in range 1..65535', () => {
	expect(parseOptionalPort(1)).toBe(1);
	expect(parseOptionalPort(65535)).toBe(65535);
	expect(parseOptionalPort('993')).toBe(993);
});

test('parseOptionalPort throws for out-of-range, float, and non-numeric values', () => {
	expect(() => parseOptionalPort(0)).toThrow('Port must be between 1 and 65535');
	expect(() => parseOptionalPort(65536)).toThrow('Port must be between 1 and 65535');
	expect(() => parseOptionalPort(1.5)).toThrow('Port must be between 1 and 65535');
	expect(() => parseOptionalPort('abc')).toThrow('Port must be between 1 and 65535');
	expect(() => parseOptionalPort('1.5')).toThrow('Port must be between 1 and 65535');
});

test('parseOptionalPort uses the custom label in the error message', () => {
	expect(() => parseOptionalPort(0, 'imapPort')).toThrow('imapPort must be between 1 and 65535');
	expect(() => parseOptionalPort('nope', 'smtpPort')).toThrow('smtpPort must be between 1 and 65535');
});

test('OAuth client-credentials token is cached across parser calls and fetch uses redirect manual', async () => {
	const user = makeUser(db(), { email: 'oauth-cache@example.com' });
	updateSettings({ allowUserParsingProviders: true, globalAiEnabled: false });
	saveEmailProcessingConfig(user.id, {
		enabled: false, imapHost: null, imapPort: null, imapSecurity: 'ssl/tls', imapUsername: null,
		imapMailbox: 'INBOX', useImapForSmtp: false, smtpHost: null, smtpPort: null,
		smtpSecurity: 'starttls', smtpUsername: null, smtpFrom: null, aiEnabled: true,
		aiBaseUrl: 'https://ai.example/v1', aiModel: 'travel', aiTokenUrl: 'https://auth.example/token',
		aiClientId: 'client', aiClientSecret: 'secret', aiScope: 'parse'
	});
	const aiPayload = JSON.stringify({ choices: [{ message: { content: JSON.stringify({ isTravel: true, tripName: 'Paris', type: 'flight', title: 'Flight', startAt: '2027-05-03T10:00:00Z' }) } }] });
	const fetchMock = vi.spyOn(globalThis, 'fetch')
		.mockResolvedValueOnce(new Response(JSON.stringify({ access_token: 'cached-tok', expires_in: 600 }), { status: 200 }))
		.mockResolvedValueOnce(new Response(aiPayload, { status: 200 }))
		.mockResolvedValueOnce(new Response(aiPayload, { status: 200 }));
	try {
		await expect(parseEmailForUser(user.id, 'Flight', 'May 3, 2027')).resolves.toMatchObject({ tripName: 'Paris' });
		await expect(parseEmailForUser(user.id, 'Flight', 'May 3, 2027')).resolves.toMatchObject({ tripName: 'Paris' });
		expect(fetchMock).toHaveBeenCalledTimes(3);
		for (const call of fetchMock.mock.calls) {
			expect(call[1]?.redirect).toBe('manual');
		}
	} finally {
		fetchMock.mockRestore();
	}
});

test.each(['https://user:pass@ai.example/v1', 'ftp://ai.example/v1'])('invalid AI endpoint URL %s falls back to local parsing without calling fetch', async (aiBaseUrl) => {
	const user = makeUser(db(), { email: `bad-url-${Math.random().toString(36).slice(2)}@example.com` });
	updateSettings({ allowUserParsingProviders: true, globalAiEnabled: false });
	saveEmailProcessingConfig(user.id, {
		enabled: false, imapHost: null, imapPort: null, imapSecurity: 'ssl/tls', imapUsername: null,
		imapMailbox: 'INBOX', useImapForSmtp: false, smtpHost: null, smtpPort: null,
		smtpSecurity: 'starttls', smtpUsername: null, smtpFrom: null, aiEnabled: true,
		aiBaseUrl, aiModel: 'travel', aiToken: 'tok', aiTokenUrl: null, aiClientId: null, aiClientSecret: null, aiScope: null
	});
	const fetchMock = vi.spyOn(globalThis, 'fetch');
	try {
		const parsed = await parseEmailForUser(user.id, 'Flight confirmation to Tokyo', 'Departure: May 3, 2027 at 10:30 AM\nConfirmation: ABC123');
		expect(parsed).toMatchObject({ isTravel: true, type: 'flight' });
		expect(fetchMock).not.toHaveBeenCalled();
	} finally {
		fetchMock.mockRestore();
	}
});

test('parseAiJson throws beyond MAX_AI_JSON_CHARS and oversized AI response falls back to local parsing', async () => {
	expect(() => parseAiJson('x'.repeat(MAX_AI_JSON_CHARS + 1))).toThrow();

	const user = makeUser(db(), { email: 'oversized@example.com' });
	updateSettings({ allowUserParsingProviders: true, globalAiEnabled: false });
	saveEmailProcessingConfig(user.id, {
		enabled: false, imapHost: null, imapPort: null, imapSecurity: 'ssl/tls', imapUsername: null,
		imapMailbox: 'INBOX', useImapForSmtp: false, smtpHost: null, smtpPort: null,
		smtpSecurity: 'starttls', smtpUsername: null, smtpFrom: null, aiEnabled: true,
		aiBaseUrl: 'https://ai.example/v1', aiModel: 'travel', aiToken: 'tok', aiTokenUrl: null, aiClientId: null, aiClientSecret: null, aiScope: null
	});
	const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response('x'.repeat(MAX_AI_RESPONSE_BYTES + 1), { status: 200 }));
	try {
		const parsed = await parseEmailForUser(user.id, 'Flight confirmation to Tokyo', 'Departure: May 3, 2027 at 10:30 AM\nConfirmation: ABC123');
		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(parsed).toMatchObject({ isTravel: true, type: 'flight' });
	} finally {
		fetchMock.mockRestore();
	}
});

function mime(headers: string[], body = 'Hello'): string {
	return `${headers.join('\r\n')}\r\n\r\n${body}\r\n`;
}

function headerMap(entries: Array<[string, unknown]>): ParsedMail['headers'] {
	return new Map(entries) as ParsedMail['headers'];
}

function syntheticMail(over: Partial<ParsedMail> = {}): ParsedMail {
	return {
		attachments: [],
		headers: new Map(),
		headerLines: [],
		from: { value: [{ address: 'alice@example.com', name: '' }], text: 'alice@example.com', html: '' },
		...over
	} as ParsedMail;
}

function userByEmail(email: string) {
	const existing = db().selectFrom(users).executeSync().find((row) => row.email === email);
	if (existing) return { id: Number(existing.id), email: existing.email };
	const created = makeUser(db(), { email });
	return { id: created.id, email: created.email };
}

function ingestionRow(messageId: string) {
	return db().selectFrom(emailIngestions).executeSync().find((row) => row.message_id === messageId);
}

function enableOutboundMail() {
	updateSettings({
		smtpHost: 'smtp.example.com', smtpPort: 587, smtpSecurity: 'starttls', smtpUser: null, smtpPass: null,
		smtpFrom: 'notifications@example.com', allowUserSmtp: false, allowUserParsingProviders: false,
		globalAiEnabled: false, globalImapUsername: null
	});
	sentMail.length = 0;
}

function userInbox(over: { imap_username?: string | null; smtp_from?: string | null } = {}) {
	return {
		ai_enabled: false,
		imap_username: over.imap_username === undefined ? 'trips@example.com' : over.imap_username,
		smtp_from: over.smtp_from === undefined ? 'trips@example.com' : over.smtp_from
	} as NonNullable<Parameters<typeof processInboxMessage>[1]>;
}

const TRAVEL_BODY = 'Departure: May 3, 2027 at 10:30 AM\nConfirmation: ABC123';

function travelMime(from: string, extra: string[] = []): string {
	return mime([`From: ${from}`, 'To: trips@example.com', 'Subject: Flight confirmation to Tokyo', ...extra], TRAVEL_BODY);
}

function mailedText(message: Record<string, unknown> | undefined): string {
	return `${message?.subject ?? ''}\n${message?.text ?? ''}\n${message?.html ?? ''}`;
}

test.each(['auto-replied', 'auto-generated; reason=confirm'])('shouldReplyToSender rejects Auto-Submitted %s', async (value) => {
	const mail = await simpleParser(mime(['From: alice@example.com', `Auto-Submitted: ${value}`, 'Subject: Hi']));
	expect(shouldReplyToSender(mail)).toBe(false);
});

test.each(['bulk', 'junk', 'list', 'auto_reply', 'auto-reply'])('shouldReplyToSender rejects Precedence %s', async (value) => {
	const mail = await simpleParser(mime(['From: alice@example.com', `Precedence: ${value}`, 'Subject: Hi']));
	expect(shouldReplyToSender(mail)).toBe(false);
});

test('shouldReplyToSender rejects List-Id even when mailparser folds it onto list', async () => {
	const mail = await simpleParser(mime(['From: alice@example.com', 'List-Id: <news.example.com>', 'Subject: News']));
	expect(mail.headers.get('list-id')).toBeUndefined();
	expect(mail.headers.get('list')).toHaveProperty('id');
	expect(mail.headerLines.some((header) => header.key.toLowerCase() === 'list-id')).toBe(true);
	expect(shouldReplyToSender(mail)).toBe(false);
	const unsubscribe = await simpleParser(mime(['From: alice@example.com', 'List-Unsubscribe: <mailto:leave@example.com>', 'Subject: Hi']));
	expect(shouldReplyToSender(unsubscribe)).toBe(true);
});

test.each(['All', 'OOF, AutoReply'])('shouldReplyToSender rejects X-Auto-Response-Suppress %s', async (value) => {
	const mail = await simpleParser(mime(['From: alice@example.com', `X-Auto-Response-Suppress: ${value}`, 'Subject: Hi']));
	expect(shouldReplyToSender(mail)).toBe(false);
});

test('shouldReplyToSender rejects an empty Return-Path and allows a real one', async () => {
	const empty = await simpleParser(mime(['From: alice@example.com', 'Return-Path: <>', 'Subject: Hi']));
	const parsed = empty.headers.get('return-path') as { text?: string; value?: { address?: string }[] };
	expect(parsed.text).toBe('');
	expect(parsed.value?.[0]?.address).toBe('');
	expect(typeof parsed).not.toBe('string');
	expect(shouldReplyToSender(empty)).toBe(false);
	const filled = await simpleParser(mime(['From: alice@example.com', 'Return-Path: <alice@example.com>', 'Subject: Hi']));
	expect(shouldReplyToSender(filled)).toBe(true);
});

test.each([
	'mailer-daemon@mx.example.com',
	'POSTMASTER@example.com',
	'no-reply@airline.com',
	'noreply@airline.com',
	'noreply+booking@airline.com'
])('shouldReplyToSender rejects automated sender %s', async (from) => {
	const mail = await simpleParser(mime([`From: ${from}`, 'Subject: Hi']));
	expect(shouldReplyToSender(mail)).toBe(false);
});

test('shouldReplyToSender rejects configured inbox and sender addresses', async () => {
	const mail = await simpleParser(mime(['From: Trips@Example.com', 'Subject: Hi']));
	expect(shouldReplyToSender(mail, { imapUsername: 'trips@example.com' })).toBe(false);
	expect(shouldReplyToSender(mail, { smtpFrom: 'TRIPS@example.com' })).toBe(false);
	expect(shouldReplyToSender(mail, { globalImapUsername: 'trips@example.com' })).toBe(false);
	expect(shouldReplyToSender(mail, { globalSmtpFrom: 'trips@example.com' })).toBe(false);
	expect(shouldReplyToSender(mail, { imapUsername: '   ', smtpFrom: '', globalImapUsername: null, globalSmtpFrom: null })).toBe(true);
	expect(shouldReplyToSender(mail, { imapUsername: 'other@example.com' })).toBe(true);
});

test('shouldReplyToSender allows a human sender and Auto-Submitted no', async () => {
	const human = await simpleParser(mime(['From: alice@example.com', 'To: trips@example.com', 'Subject: Hello'], 'Just saying hi'));
	expect(shouldReplyToSender(human)).toBe(true);
	expect(shouldReplyToSender(await simpleParser(mime(['From: No Reply <person@airline.com>', 'Subject: Hi'])))).toBe(true);
	const allowed = await simpleParser(mime(['From: alice@example.com', 'Auto-Submitted: no', 'Subject: Hello']));
	expect(shouldReplyToSender(allowed)).toBe(true);
	expect(shouldReplyToSender(await simpleParser(mime(['From: alice@example.com', 'Precedence: normal', 'Subject: Hello'])))).toBe(true);
	expect(shouldReplyToSender(await simpleParser(mime(['Subject: Hello'])))).toBe(false);
	expect(shouldReplyToSender(human, { inboxKind: 'user', isIgnored: true, userEmail: 'alice@example.com' })).toBe(true);
	expect(shouldReplyToSender(human, { inboxKind: 'user', isIgnored: true, userEmail: 'other@example.com' })).toBe(false);
	expect(shouldReplyToSender(human, { inboxKind: 'user', isIgnored: false, userEmail: 'other@example.com' })).toBe(true);
	expect(shouldReplyToSender(human, { inboxKind: 'global', isIgnored: true, userEmail: 'other@example.com' })).toBe(true);
});

test('shouldReplyToSender reads synthetic header shapes from headers or header lines', () => {
	expect(shouldReplyToSender(syntheticMail({
		headers: headerMap([['auto-submitted', { value: 'auto-replied', params: {} }]])
	}))).toBe(false);
	expect(shouldReplyToSender(syntheticMail({
		headers: headerMap([['auto-submitted', { value: 'no', params: {} }]])
	}))).toBe(true);
	expect(shouldReplyToSender(syntheticMail({
		headers: headerMap([['auto-submitted', ['no', 'auto-generated']]])
	}))).toBe(false);
	expect(shouldReplyToSender(syntheticMail({
		headers: headerMap([['precedence', 'Junk, normal']])
	}))).toBe(false);
	expect(shouldReplyToSender(syntheticMail({
		headers: headerMap([['list-id', '<news.example.com>']]),
		headerLines: []
	}))).toBe(false);
	expect(shouldReplyToSender(syntheticMail({
		headers: headerMap([]),
		headerLines: [{ key: 'list-id', line: 'List-Id: <news.example.com>' }]
	}))).toBe(false);
	expect(shouldReplyToSender(syntheticMail({
		headers: headerMap([]),
		headerLines: [{ key: 'x-auto-response-suppress', line: 'X-Auto-Response-Suppress: All' }]
	}))).toBe(false);
	expect(shouldReplyToSender(syntheticMail({
		headers: headerMap([['return-path', '<>']]),
		headerLines: []
	}))).toBe(false);
	expect(shouldReplyToSender(syntheticMail({
		headers: headerMap([['return-path', { value: [{ address: '', name: '' }], text: '', html: '<span></span>' }]]),
		headerLines: []
	}))).toBe(false);
	expect(shouldReplyToSender(syntheticMail({
		headers: headerMap([['return-path', '']]),
		headerLines: []
	}))).toBe(false);
	expect(shouldReplyToSender(syntheticMail({
		headers: headerMap([]),
		headerLines: [{ key: 'return-path', line: 'Return-Path: <>' }]
	}))).toBe(false);
	expect(shouldReplyToSender(syntheticMail({
		headers: headerMap([['return-path', { value: [{ address: 'alice@example.com', name: '' }], text: 'alice@example.com', html: '' }]]),
		headerLines: [{ key: 'return-path', line: 'Return-Path: <alice@example.com>' }]
	}))).toBe(true);
});

test('noreply and auto-generated travel mail is imported with no reply', async () => {
	enableOutboundMail();
	const noreplyUser = makeUser(db(), { email: 'traveler-noreply@example.com' });
	const noreplyId = 'noreply-flight';
	expect(await processInboxMessage(noreplyUser.id, userInbox(), await simpleParser(travelMime('noreply@airline.com')), noreplyId, 'user')).toBe(true);
	const noreply = ingestionRow(noreplyId);
	expect(noreply?.status).toBe('imported');
	expect(listSegmentsForTrip(Number(noreply?.trip_id))[0]?.confirmationNumber).toBe('ABC123');

	const autoUser = makeUser(db(), { email: 'traveler-auto@example.com' });
	const autoId = 'auto-generated-flight';
	expect(await processInboxMessage(autoUser.id, userInbox(), await simpleParser(travelMime('bookings@airline.com', ['Auto-Submitted: auto-generated'])), autoId, 'user')).toBe(true);
	expect(ingestionRow(autoId)?.status).toBe('imported');
	expect(listSegmentsForTrip(Number(ingestionRow(autoId)?.trip_id))[0]?.confirmationNumber).toBe('ABC123');
	expect(sentMail).toHaveLength(0);
});

test('travel mail from an external human on a per-user inbox is imported and acknowledged', async () => {
	enableOutboundMail();
	const user = makeUser(db(), { email: 'traveler-friend@example.com' });
	const messageId = 'friend-flight';
	expect(await processInboxMessage(user.id, userInbox(), await simpleParser(travelMime('friend@example.com')), messageId, 'user')).toBe(true);
	expect(ingestionRow(messageId)?.status).toBe('imported');
	expect(listSegmentsForTrip(Number(ingestionRow(messageId)?.trip_id))[0]?.confirmationNumber).toBe('ABC123');
	expect(sentMail).toHaveLength(1);
	expect(sentMail[0]?.to).toBe('friend@example.com');
	expect(sentMail[0]?.headers).toEqual({ 'Auto-Submitted': 'auto-replied' });
	expect(mailedText(sentMail[0])).not.toContain('ABC123');
});

test('forwarded travel mail from the account email is imported and acknowledged without the confirmation number', async () => {
	enableOutboundMail();
	const user = userByEmail('alice@example.com');
	const messageId = 'alice-forward';
	expect(await processInboxMessage(user.id, userInbox(), await simpleParser(travelMime('alice@example.com')), messageId, 'user')).toBe(true);
	const row = ingestionRow(messageId);
	expect(row?.status).toBe('imported');
	expect(listSegmentsForTrip(Number(row?.trip_id))[0]?.confirmationNumber).toBe('ABC123');
	expect(sentMail).toHaveLength(1);
	expect(sentMail[0]?.to).toBe('alice@example.com');
	expect(sentMail[0]?.headers).toEqual({ 'Auto-Submitted': 'auto-replied' });
	expect(mailedText(sentMail[0])).not.toContain('ABC123');
});

test('configured self addresses are imported without a reply', async () => {
	enableOutboundMail();
	const user = makeUser(db(), { email: 'traveler-self@example.com' });
	expect(await processInboxMessage(user.id, userInbox(), await simpleParser(travelMime('TRIPS@example.com')), 'self-imap', 'user')).toBe(true);
	expect(await processInboxMessage(user.id, userInbox(), await simpleParser(travelMime('notifications@example.com')), 'self-smtp', 'user')).toBe(true);
	expect(ingestionRow('self-imap')?.status).toBe('imported');
	expect(ingestionRow('self-smtp')?.status).toBe('imported');
	expect(sentMail).toHaveLength(0);
});

test('non-travel mail from an external sender on a per-user inbox gets no reply', async () => {
	enableOutboundMail();
	const user = userByEmail('alice@example.com');
	for (const [from, messageId] of [['friend@example.com', 'friend-lunch'], ['news@promo.example', 'promo-news']] as const) {
		const mail = await simpleParser(mime([`From: ${from}`, 'To: trips@example.com', 'Subject: Hello'], 'Nothing about travel here.'));
		expect(await processInboxMessage(user.id, userInbox(), mail, messageId, 'user')).toBe(false);
		expect(ingestionRow(messageId)?.status).toBe('ignored');
	}
	expect(sentMail).toHaveLength(0);
});

test('global inbox still replies when ingestion does not import a trip', async () => {
	enableOutboundMail();
	const user = makeUser(db(), { email: 'global-user@example.com' });
	const mail = await simpleParser(mime(['From: friend@example.com', 'To: inbox@example.com', 'Subject: Hello'], 'No travel here.'));
	expect(await processInboxMessage(user.id, null, mail, 'global-friend', 'global')).toBe(false);
	expect(ingestionRow('global-friend')?.status).toBe('ignored');
	expect(sentMail).toHaveLength(1);
	expect(sentMail[0]?.headers).toEqual({ 'Auto-Submitted': 'auto-replied' });
	expect(String(sentMail[0]?.text)).toContain('could not find travel details');
});

test('non-travel mail from the account email gets the missing-details reply', async () => {
	enableOutboundMail();
	const user = userByEmail('alice@example.com');
	const messageId = 'alice-note';
	const mail = await simpleParser(mime(['From: alice@example.com', 'To: trips@example.com', 'Subject: Hello'], 'Just a note with no dates.'));
	expect(await processInboxMessage(user.id, userInbox(), mail, messageId, 'user')).toBe(false);
	expect(ingestionRow(messageId)?.status).toBe('ignored');
	expect(sentMail).toHaveLength(1);
	expect(String(sentMail[0]?.text)).toContain('could not find travel details');
	expect(sentMail[0]?.headers).toEqual({ 'Auto-Submitted': 'auto-replied' });
});

test('failed per-user ingestion replies only to the account email', async () => {
	enableOutboundMail();
	const user = makeUser(db(), { email: 'alice-fail@example.com' });
	const createTrip = vi.spyOn(tripsRepo, 'createTrip').mockImplementation(() => {
		throw new Error('db down');
	});
	try {
		await processInboxMessage(user.id, userInbox(), await simpleParser(travelMime('friend@example.com')), 'fail-external', 'user');
		expect(ingestionRow('fail-external')?.status).toBe('failed');
		expect(sentMail).toHaveLength(0);
		await processInboxMessage(user.id, userInbox(), await simpleParser(travelMime('alice-fail@example.com')), 'fail-own', 'user');
		expect(ingestionRow('fail-own')?.status).toBe('failed');
		expect(sentMail).toHaveLength(1);
		expect(String(sentMail[0]?.text)).toContain('because an error occurred');
		expect(sentMail[0]?.headers).toEqual({ 'Auto-Submitted': 'auto-replied' });
		expect(mailedText(sentMail[0])).not.toContain('ABC123');
	} finally {
		createTrip.mockRestore();
	}
});

test('sendMail omits headers unless a non-empty headers bag is passed', async () => {
	enableOutboundMail();
	await sendMail('person@example.com', { title: 'Password reset', body: 'Use the link.' });
	expect(sentMail.at(-1)).not.toHaveProperty('headers');
	await sendMail('person@example.com', { title: 'Password reset', body: 'Use the link.' }, undefined, {});
	expect(sentMail.at(-1)).not.toHaveProperty('headers');
	await sendMail('person@example.com', { title: 'Password reset', body: 'Use the link.' }, undefined, { headers: {} });
	expect(sentMail.at(-1)).not.toHaveProperty('headers');
	await sendMail('person@example.com', { title: 'Ingestion', body: 'Added' }, undefined, { headers: { 'Auto-Submitted': 'auto-replied' } });
	expect(sentMail.at(-1)?.headers).toEqual({ 'Auto-Submitted': 'auto-replied' });
});
