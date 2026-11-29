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

import {
	buildEmailIngestionReply, clearAiTokenCacheForTests, extractEmailText, findUserForEmailSender,
	getEmailProcessingConfig, ingestParsedEmail, matchTrip, MAX_AI_JSON_CHARS, MAX_AI_RESPONSE_BYTES,
	MAX_EMAIL_HTML_CHARS, MAX_PARSED_EMAIL_ITEMS, normalizeMailSecurity, parseAiJson, parseEmailForUser,
	parseMailSecurityStrict, parseOptionalPort, parseTravelEmailLocal, processInboxMessage,
	saveEmailProcessingConfig, shouldReplyToSender, type ParsedTravelEmail
} from './emailProcessing';
import { sendMail } from './notify';
import { updateSettings } from './settings';
import { encrypt } from './crypto';
import { auditLogs, emailIngestions, userEmailProcessingConfigs, users } from './db/mongrelSchema';
import { segmentLocalDateTime } from '$lib/segmentDay';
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
	const parsed = await parseEmailForUser(user.id, 'Flight', 'May 3, 2027');
	expect(parsed).toMatchObject({ isTravel: true, tripName: 'Paris', type: 'flight', title: 'Flight', startAt: '2027-05-03T10:00:00Z' });
	expect(parsed.items).toBeUndefined();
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
		startAt: '2026-10-03T09:00:00',
		endAt: '2026-10-12T09:00:00'
	});
});

test('local parser keeps same-line labelled dates ahead of forwarded headers', () => {
	const parsed = parseTravelEmailLocal('Hotel confirmation', 'Date: Sep 24 2026\nCheck-in: Oct 3 2026 3:00 PM\nCheck-out: Oct 12 2026 11:00 AM');
	expect(parsed.startAt).toBe('2026-10-03T15:00:00');
	expect(parsed.endAt).toBe('2026-10-12T11:00:00');
});

test.each([
	['14 June 2026', '2026-06-14T00:00:00'],
	['14 Jun 2026', '2026-06-14T00:00:00'],
	['14 June, 2026', '2026-06-14T00:00:00'],
	['14 June 2026 at 10:30 AM', '2026-06-14T10:30:00'],
	['14 June 2026 14:30', '2026-06-14T14:30:00'],
	['Sep 24, 2026 14:30', '2026-09-24T14:30:00'],
	['2026-06-14', '2026-06-14T00:00:00'],
	['2026-06-14 10:30', '2026-06-14T10:30:00'],
	['2026-06-14T10:30:42Z', '2026-06-14T10:30:42.000Z'],
	['2026-06-14 10:30 +0200', '2026-06-14T10:30:00.000+02:00']
])('local parser reads %s without using the host timezone', (date, startAt) => {
	expect(parseTravelEmailLocal('Flight', `Departure: ${date}`)).toMatchObject({ isTravel: true, startAt });
});

test.each(['31 February 2026', '2026-02-30', 'February 29, 2027'])('local parser rejects impossible date %s', (date) => {
	expect(parseTravelEmailLocal('Flight', `Departure: ${date}`).isTravel).toBe(false);
});

test('local parser drops an arrival whose instant precedes departure', () => {
	const parsed = parseTravelEmailLocal('Flight', 'Departure: 2026-06-14T10:30:00Z\nArrival: 2026-06-14T11:30:00+02:00');
	expect(parsed.isTravel).toBe(true);
	expect(parsed.endAt).toBeUndefined();
});

const parsedFlight: ParsedTravelEmail = {
	isTravel: true, tripName: 'Chicago trip', type: 'flight', title: 'Outbound',
	startAt: '2026-06-14T10:30:00'
};

test.each(['not-a-date', '2026-02-30', '2026-06-13T10:30:00'])('ingestion drops invalid or inverted end %s', (endAt) => {
	const user = makeUser(db());
	const result = ingestParsedEmail(user.id, { ...parsedFlight, endAt });
	expect(result).not.toBeNull();
	expect(listSegmentsForTrip(result!.tripId)).toMatchObject([{ endAt: null, endTz: null }]);
	expect(tripsRepo.getTripById(result!.tripId)).toMatchObject({ startDate: '2026-06-14', endDate: '2026-06-14' });
});

test('ingestion rejects an invalid start without creating a trip', () => {
	const user = makeUser(db());
	expect(ingestParsedEmail(user.id, { ...parsedFlight, startAt: '2026-02-30' })).toBeNull();
	expect(tripsRepo.listTripsForUser(user.id)).toEqual([]);
});

test.each([
	['America/New_York', '2026-06-14T10:30:00', '2026-06-14T14:30:00.000Z', 'America/New_York'],
	['', '2026-06-14T10:30:00', '2026-06-14T10:30:00.000Z', 'UTC'],
	['Unknown/Zone', '2026-06-14T10:30:00', '2026-06-14T10:30:00.000Z', 'UTC'],
	['America/New_York', '2026-06-14T10:30:00+02:00', '2026-06-14T08:30:00.000Z', 'UTC+2'],
	['America/New_York', ' 2026-06-14 10:30:00 +0200 ', '2026-06-14T08:30:00.000Z', 'UTC+2'],
	['America/New_York', '2026-06-14T10:30:00Z', '2026-06-14T10:30:00.000Z', 'UTC']
])('ingestion with timezone %j stores %s as %s in %s', (timezone, rawStart, startAt, startTz) => {
	const user = makeUser(db(), { timezone });
	const result = ingestParsedEmail(user.id, { ...parsedFlight, startAt: rawStart });
	expect(result).not.toBeNull();
	const [segment] = listSegmentsForTrip(result!.tripId);
	expect(segment).toMatchObject({ startAt, startTz });
	expect(segmentLocalDateTime(segment.startAt, segment.startTz)?.toFormat('HH:mm')).toBe('10:30');
});

test('ingestion matches the first valid leg and expands the trip to cover every leg', () => {
	const user = makeUser(db(), { timezone: 'America/New_York' });
	const trip = makeTrip(db(), user.id, { startDate: '2026-06-14', endDate: '2026-06-15' });
	const result = ingestParsedEmail(user.id, {
		...parsedFlight, items: [
			{ ...parsedFlight, startAt: 'invalid' },
			{ ...parsedFlight, startAt: '2026-06-14T23:30:00' },
			{ ...parsedFlight, startAt: '2026-06-12T10:30:00', title: ' ' },
			{ ...parsedFlight, startAt: '2026-06-16T10:30:00', endAt: '2026-06-17T10:30:00-04:00' }
		]
	});
	expect(result).toEqual({ tripId: trip.id, created: false });
	expect(tripsRepo.getTripById(trip.id)).toMatchObject({ startDate: '2026-06-12', endDate: '2026-06-17' });
	expect(listSegmentsForTrip(trip.id)).toMatchObject([
		{ title: 'Outbound', startAt: '2026-06-12T14:30:00.000Z' },
		{ startAt: '2026-06-15T03:30:00.000Z' },
		{ endAt: '2026-06-17T14:30:00.000Z', endTz: 'UTC-4' }
	]);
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

test('email text prefers the unchanged plain-text MIME part', () => {
	expect(extractEmailText(syntheticMail({ text: '  Departure\r\n', html: '<p>Different</p>' }))).toBe('  Departure\r\n');
	expect(extractEmailText(syntheticMail({ text: ' \t', html: '<p>Fallback</p>' }))).toBe('Fallback');
});

test.each([false as const, '', ' \r\n'])('email text handles missing or empty HTML %j', (html) => {
	expect(extractEmailText(syntheticMail({ html }))).toBe('');
});

test('email text strips scripts, style, comments and encoded tags and decodes entities once', () => {
	const html = [
		'<STYLE media="screen">\n.fake { content: "Hotel 31 February 2026"; }\n</STYLE>',
		'<ScRiPt type="text/javascript">\nflight = "2025-12-31";\n</ScRiPt>',
		'<!-- Departure: May 1, 2026 -->',
		'<h2>\t Paris&nbsp;&amp; Lyon </h2>\r\n',
		'<div>&quot;O&#39;Hare&quot; &apos;airport&apos; &#65;&#x1F6EB;</div><br /><hr>',
		'&lt;script&gt;alert(1)&lt;/script&gt;&#60;style&#62;fake CSS&#60;/style&#62;&lt;b&gt;Visible&lt;/b&gt;<br>',
		'5 &gt; 3 &amp;lt; &#x110000; &#55296;'
	].join('');
	expect(extractEmailText(syntheticMail({ html }))).toBe(
		'Paris & Lyon\n\n"O\'Hare" \'airport\' A🛫\n\nVisible\n5 > 3 &lt; � �'
	);
});

test.each(['<script', '<style>fake date: 2027-04-01'])('email text caps raw HTML and drops a truncated %s block', (opening) => {
	const prefix = '<p>Retained</p>';
	const padding = ' '.repeat(MAX_EMAIL_HTML_CHARS - prefix.length - opening.length);
	const html = `${prefix}${padding}${opening}>Departure: 2027-05-03</script></style><p>Beyond cap</p>`;
	expect(extractEmailText(syntheticMail({ html }))).toBe('Retained');
});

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

test.each([
	{
		kind: 'user' as const, timezone: 'America/Chicago', subject: 'Flight confirmation', type: 'flight',
		html: '<table><tr><td>Departure:</td><td>14 June 2026 at 10:30 AM</td></tr><tr><td>Destination:</td><td>Paris</td></tr><tr><td>Confirmation:</td><td>FLY123</td></tr></table>',
		destination: 'Paris', confirmationNumber: 'FLY123', startDate: '2026-06-14', endDate: '2026-06-14',
		startAt: '2026-06-14T15:30:00.000Z', endAt: null
	},
	{
		kind: 'global' as const, timezone: 'UTC', subject: 'Hotel booking confirmation', type: 'hotel',
		html: '<table><tr><th>Check-in Date</th></tr><tr><td>Oct 3 2026 3:00 PM</td></tr><tr><th>Check-out Date</th></tr><tr><td>Oct 12 2026 11:00 AM</td></tr><tr><th>Confirmation Number</th></tr><tr><td>STAY123</td></tr></table><p>Destination: Rome</p>',
		destination: 'Rome', confirmationNumber: 'STAY123', startDate: '2026-10-03', endDate: '2026-10-12',
		startAt: '2026-10-03T15:00:00.000Z', endAt: '2026-10-12T11:00:00.000Z'
	}
])('HTML-only $type confirmation is ingested on a $kind inbox', async ({
	kind, timezone, subject, type, html, destination, confirmationNumber, startDate, endDate, startAt, endAt
}) => {
	enableOutboundMail();
	const user = makeUser(db(), { timezone });
	const messageId = `html-${type}`;
	const mail = await simpleParser(mime([
		`From: ${user.email}`, `Subject: ${subject}`, 'Content-Type: text/html; charset=utf-8'
	], html), { skipHtmlToText: true });
	expect(mail.text).toBeFalsy();
	expect(await processInboxMessage(user.id, kind === 'user' ? userInbox() : null, mail, messageId, kind)).toBe(true);
	const tripId = Number(ingestionRow(messageId)?.trip_id);
	expect(tripsRepo.getTripById(tripId)).toMatchObject({ destination, startDate, endDate });
	expect(listSegmentsForTrip(tripId)).toMatchObject([{ type, confirmationNumber, startAt, startTz: timezone, endAt, location: destination }]);
	expect(sentMail[0]?.headers).toEqual({ 'Auto-Submitted': 'auto-replied' });
	expect(mailedText(sentMail[0])).not.toContain(confirmationNumber);
});

function aiResponse(itinerary: object): Response {
	return Response.json({ choices: [{ message: { content: JSON.stringify(itinerary) } }] });
}

test.each([
	{ ...parsedFlight, tripName: ' ' },
	{ ...parsedFlight, items: [{ ...parsedFlight, title: ' ' }] },
	{ ...parsedFlight, startAt: 'May 3, 2027' }
])('AI falls back to the local parser for invalid itinerary data %#', async (itinerary) => {
	const user = makeUser(db());
	updateSettings({ globalAiEnabled: true, globalAiBaseUrl: 'https://ai.example/v1', globalAiModel: 'travel', globalAiToken: encrypt('token') });
	const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(aiResponse(itinerary));
	try {
		await expect(parseEmailForUser(user.id, 'Flight', 'Departure: June 15, 2026')).resolves.toMatchObject({
			isTravel: true, tripName: 'Flight', startAt: '2026-06-15T00:00:00'
		});
	} finally {
		fetchMock.mockRestore();
	}
});

test('AI imports outbound and return legs with one confirmation and deduplicates by instant', async () => {
	enableOutboundMail();
	const user = makeUser(db());
	updateSettings({ globalAiEnabled: true, globalAiBaseUrl: 'https://ai.example/v1', globalAiModel: 'travel', globalAiToken: encrypt('token') });
	const outbound = { type: 'flight', title: 'Outbound ABC123', startAt: '2027-05-03T10:00:00Z', location: 'Chicago', endAt: 'invalid' };
	const returning = { type: 'flight', title: 'Return', startAt: '2027-05-08T10:00:00Z', endAt: '2027-05-07T10:00:00Z' };
	const itinerary = {
		isTravel: true, tripName: 'Tokyo ABC123', destination: 'Tokyo', confirmationNumber: 'ABC123',
		items: [null, { ...outbound, title: ' ' }, { ...outbound, startAt: '2027-02-30' }, outbound,
			{ ...outbound, startAt: '2027-05-03T10:00:00.000Z', confirmationNumber: 'abc123' }, returning]
	};
	const fetchMock = vi.spyOn(globalThis, 'fetch')
		.mockResolvedValueOnce(aiResponse(itinerary))
		.mockResolvedValueOnce(aiResponse(itinerary))
		.mockResolvedValueOnce(aiResponse({ ...itinerary, items: [outbound, { ...returning, startAt: '2027-05-08T12:00:00+02:00', confirmationNumber: 'abc123' }] }));
	try {
		const parsed = await parseEmailForUser(user.id, 'Flight', '');
		expect(parsed).toMatchObject({
			type: 'flight', title: outbound.title, startAt: outbound.startAt, endAt: undefined,
			destination: 'Tokyo', location: 'Chicago', confirmationNumber: 'ABC123'
		});
		expect(parsed.items).toHaveLength(3);
		expect(parsed.items?.[2]?.endAt).toBeUndefined();
		const mail = await simpleParser(mime([`From: ${user.email}`, 'Subject: Flight booking ABC123'], TRAVEL_BODY));
		expect(await processInboxMessage(user.id, null, mail, 'multi-first', 'global')).toBe(true);
		const tripId = Number(ingestionRow('multi-first')?.trip_id);
		expect(tripsRepo.getTripById(tripId)).toMatchObject({
			name: 'Tokyo', destination: 'Tokyo', startDate: '2027-05-03', endDate: '2027-05-08'
		});
		const segments = listSegmentsForTrip(tripId);
		expect(segments).toMatchObject([
			{ type: 'flight', title: 'Outbound', confirmationNumber: 'ABC123', startAt: '2027-05-03T10:00:00.000Z', endAt: null },
			{ type: 'flight', title: 'Return', confirmationNumber: 'ABC123', startAt: '2027-05-08T10:00:00.000Z', endAt: null }
		]);
		expect(await processInboxMessage(user.id, null, mail, 'multi-retry', 'global')).toBe(true);
		expect(Number(ingestionRow('multi-retry')?.trip_id)).toBe(tripId);
		expect(listSegmentsForTrip(tripId)).toEqual(segments);
		expect(ingestionRow('multi-first')?.subject).toBe('Flight booking');
		expect(sentMail).toHaveLength(2);
		for (const message of sentMail) expect(mailedText(message)).not.toMatch(/ABC123/i);
		const audits = db().selectFrom(auditLogs).executeSync().filter((row) => row.user_id === BigInt(user.id) && row.action === 'email_ingest');
		expect(audits).toHaveLength(2);
		for (const row of audits) expect(row.meta_json).not.toMatch(/ABC123/i);
	} finally {
		fetchMock.mockRestore();
	}
});

test('AI and ingestion each cap multi-item itineraries at 20 legs', async () => {
	const user = makeUser(db());
	updateSettings({ globalAiEnabled: true, globalAiBaseUrl: 'https://ai.example/v1', globalAiModel: 'travel', globalAiToken: encrypt('token') });
	const items = Array.from({ length: 25 }, (_, index) => ({
		type: 'flight' as const, title: `Leg ${index + 1}`, startAt: `2027-05-${String(index + 1).padStart(2, '0')}T10:00:00Z`
	}));
	const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(aiResponse({
		isTravel: true, tripName: 'Long trip', items: [{ ...items[0], type: 'unknown' }, ...items.slice(1)]
	}));
	try {
		const parsed = await parseEmailForUser(user.id, 'Flight', '');
		expect(parsed.items).toHaveLength(MAX_PARSED_EMAIL_ITEMS);
		expect(parsed.type).toBe('note');
		const result = ingestParsedEmail(user.id, parsed);
		expect(result).not.toBeNull();
		expect(listSegmentsForTrip(result!.tripId)).toHaveLength(MAX_PARSED_EMAIL_ITEMS);
		expect(tripsRepo.getTripById(result!.tripId)?.endDate).toBe('2027-05-20');
		const direct = ingestParsedEmail(makeUser(db()).id, { ...parsed, items });
		expect(direct).not.toBeNull();
		expect(listSegmentsForTrip(direct!.tripId)).toHaveLength(MAX_PARSED_EMAIL_ITEMS);
	} finally {
		fetchMock.mockRestore();
	}
});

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
