import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { simpleParser, type ParsedMail } from 'mailparser';
import type { ComponentProps } from 'svelte';
import { render } from 'svelte/server';
import { eq } from '@visorcraft/mongreldb-kit';

const context = vi.hoisted(() => ({ kit: null as never }));
const sentMail = vi.hoisted(() => [] as Array<Record<string, unknown>>);
const imap = vi.hoisted(() => ({
	usable: true,
	connect: vi.fn(),
	getMailboxLock: vi.fn(),
	search: vi.fn(),
	fetchOne: vi.fn(),
	messageFlagsAdd: vi.fn(),
	logout: vi.fn(),
	close: vi.fn()
}));
vi.mock('imapflow', () => ({ ImapFlow: class { constructor() { return imap; } } }));
vi.mock('$app/state', () => ({ page: { url: new URL('https://roamarr.test/profile/email_processing') } }));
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
	buildEmailIngestionReply, clearAiTokenCacheForTests, deleteEmailIngestion, extractEmailText, findUserForEmailSender,
	getEmailProcessingConfig, IMAP_POLL_DEADLINE_MS, ingestParsedEmail, listRecentEmailIngestions, matchTrip, MAX_AI_JSON_CHARS, MAX_AI_RESPONSE_BYTES,
	MAX_EMAIL_HTML_CHARS, MAX_PARSED_EMAIL_ITEMS, normalizeMailSecurity, parseAiJson, parseEmailForUser,
	parseMailSecurityStrict, parseOptionalPort, parseTravelEmailLocal, pollGlobalInbox, pollUserInbox, processInboxMessage,
	safeAiErrorMessage, saveEmailProcessingConfig, shouldReplyToSender, testUserAiParser, type EmailProcessingPatch, type ParsedTravelEmail
} from './emailProcessing';
import { sendMail } from './notify';
import { getSettings, updateSettings } from './settings';
import { encrypt } from './crypto';
import { auditLogs, emailIngestions, segments, trips, userEmailProcessingConfigs, users } from './db/mongrelSchema';
import { validateOAuthUser } from './auth';
import { checkRateLimit, DEFAULT_MAX_ATTEMPTS, resetRateLimit } from './rateLimit';
import { segmentLocalDateTime } from '$lib/segmentDay';
import { makeTrip, makeUser } from '../../../tests/helpers';
import { listSegmentsForTrip } from './repositories/segmentsRepo';
import * as tripsRepo from './repositories/tripsRepo';
import type { KitDatabase } from '@visorcraft/mongreldb-kit';
import { actions, load } from '../../routes/profile/email_processing/+page.server';
import { PATCH } from '../../routes/api/mobile/email-processing/+server';
import InboundPage from '../../routes/profile/email_processing/+page.svelte';
import ParsingPage from '../../routes/profile/email_parsing/+page.svelte';
import SenderPage from '../../routes/profile/email_sender/+page.svelte';

const db = () => (context as { kit: KitDatabase }).kit;

beforeEach(() => {
	clearAiTokenCacheForTests();
	db().deleteFrom(userEmailProcessingConfigs).executeSync();
	sentMail.length = 0;
});

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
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

test('user AI parse failure falls back to global and logs the error', async () => {
	const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
	const user = makeUser(db(), { email: 'ai-fallback@example.com' });
	updateSettings({ allowUserParsingProviders: true, globalAiEnabled: true, globalAiBaseUrl: 'https://global.example/v1', globalAiModel: 'global', globalAiToken: encrypt('gtoken') });
	saveEmailProcessingConfig(user.id, {
		enabled: false, imapHost: null, imapPort: null, imapSecurity: 'ssl/tls', imapUsername: null,
		imapMailbox: 'INBOX', useImapForSmtp: false, smtpHost: null, smtpPort: null,
		smtpSecurity: 'starttls', smtpUsername: null, smtpFrom: null, aiEnabled: true,
		aiBaseUrl: 'https://user.example/v1', aiModel: 'user-model', aiTokenUrl: null,
		aiClientId: null, aiClientSecret: null, aiScope: null, aiToken: 'usertoken'
	});
	vi.spyOn(globalThis, 'fetch')
		.mockRejectedValueOnce(new Error('boom'))
		.mockResolvedValueOnce(new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ isTravel: true, tripName: 'Paris', type: 'flight', title: 'Flight', startAt: '2027-05-03T10:00:00Z' }) } }] }), { status: 200 }));
	await expect(parseEmailForUser(user.id, 'Flight', 'May 3, 2027')).resolves.toMatchObject({ tripName: 'Paris' });
	expect(errorSpy).toHaveBeenCalled();
});

test('AI result with missing tripName falls back to title instead of being discarded', async () => {
	const user = makeUser(db(), { email: 'tripname-fallback@example.com' });
	updateSettings({ globalAiEnabled: true, globalAiBaseUrl: 'https://global.example/v1', globalAiModel: 'global', globalAiToken: encrypt('gt') });
	vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ isTravel: true, type: 'hotel', title: 'Hampton Inn', startAt: '2027-05-03T10:00:00Z' }) } }] }), { status: 200 }));
	await expect(parseEmailForUser(user.id, 'Hotel', 'May 3, 2027')).resolves.toMatchObject({ tripName: 'Hampton Inn' });
});

test('user and global AI parses share one 40s budget', async () => {
	vi.spyOn(console, 'error').mockImplementation(() => {});
	const budget = new AbortController();
	const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(budget.signal);
	const user = makeUser(db(), { email: 'ai-budget@example.com' });
	updateSettings({ allowUserParsingProviders: true, globalAiEnabled: true, globalAiBaseUrl: 'https://global.example/v1', globalAiModel: 'global', globalAiToken: encrypt('gtoken') });
	saveEmailProcessingConfig(user.id, {
		enabled: false, imapHost: null, imapPort: null, imapSecurity: 'ssl/tls', imapUsername: null,
		imapMailbox: 'INBOX', useImapForSmtp: false, smtpHost: null, smtpPort: null,
		smtpSecurity: 'starttls', smtpUsername: null, smtpFrom: null, aiEnabled: true,
		aiBaseUrl: 'https://user.example/v1', aiModel: 'user-model', aiTokenUrl: null,
		aiClientId: null, aiClientSecret: null, aiScope: null, aiToken: 'usertoken'
	});
	const fetchMock = vi.spyOn(globalThis, 'fetch')
		.mockRejectedValueOnce(new Error('boom'))
		.mockResolvedValueOnce(new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ isTravel: true, tripName: 'Paris', type: 'flight', title: 'Flight', startAt: '2027-05-03T10:00:00Z' }) } }] }), { status: 200 }));
	await expect(parseEmailForUser(user.id, 'Flight', 'May 3, 2027')).resolves.toMatchObject({ tripName: 'Paris' });
	expect(timeout).toHaveBeenCalledTimes(1);
	expect(timeout).toHaveBeenCalledWith(40_000);
	expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ signal: budget.signal });
	expect(fetchMock.mock.calls[1]?.[1]).toMatchObject({ signal: budget.signal });
});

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
	{ ...parsedFlight, tripName: ' ', title: ' ' },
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

const inboundConfig: EmailProcessingPatch = {
	enabled: true, imapHost: 'imap.example.com', imapPort: 993, imapSecurity: 'ssl/tls',
	imapUsername: 'inbound@example.com', imapPassword: 'stored-password', imapMailbox: 'INBOX',
	useImapForSmtp: false, smtpHost: null, smtpPort: null, smtpSecurity: 'starttls', smtpUsername: null, smtpFrom: null,
	aiEnabled: false, aiBaseUrl: null, aiModel: null, aiTokenUrl: null, aiClientId: null, aiScope: null
};

const parserConfig = { aiEnabled: true, aiBaseUrl: 'https://parser.example/v1', aiModel: 'travel', aiToken: 'private-key' };

test.each([
	{ imapHost: 'other.example.com' }, { imapUsername: 'other@example.com' }, { imapMailbox: 'Travel' }
])('user IMAP cursor resets when the inbox changes (%j)', (change) => {
	const user = makeUser(db());
	saveEmailProcessingConfig(user.id, inboundConfig);
	db().updateTable(userEmailProcessingConfigs).set({ last_uid: 45000n }).executeSync();
	expect(saveEmailProcessingConfig(user.id, { ...inboundConfig, ...change }).lastUid).toBeNull();
});

test('user IMAP saves preserve the cursor when the inbox stays the same', () => {
	const user = makeUser(db());
	saveEmailProcessingConfig(user.id, inboundConfig);
	db().updateTable(userEmailProcessingConfigs).set({ last_uid: 45000n }).executeSync();
	for (const change of [{ imapPassword: 'replacement' }, { imapPort: 1993 }, { imapSecurity: 'starttls' as const },
		{ enabled: false }, { smtpHost: 'smtp.example.com' }, parserConfig, { imapMailbox: '' }]) {
		expect(saveEmailProcessingConfig(user.id, { ...inboundConfig, ...change }).lastUid).toBe(45000);
	}
});

function pollingInbox(kind: 'user' | 'global', lastUid = 0) {
	const user = makeUser(db());
	updateSettings({ allowUserImap: true, allowUserParsingProviders: false, globalAiEnabled: false });
	if (kind === 'user') {
		saveEmailProcessingConfig(user.id, inboundConfig);
		db().updateTable(userEmailProcessingConfigs).set({ last_uid: BigInt(lastUid) }).executeSync();
	} else {
		updateSettings({
			globalImapEnabled: true, globalImapHost: 'imap.example.com', globalImapUsername: 'global@example.com',
			globalImapPassword: encrypt('stored-password'), globalImapMailbox: 'INBOX',
			globalImapLastUid: lastUid, globalImapLastPolledAt: null, globalImapLastError: null
		});
	}
	const cursor = () => kind === 'user' ? getEmailProcessingConfig(user.id)?.lastUid : getSettings().globalImapLastUid;
	const lastError = () => kind === 'user' ? getEmailProcessingConfig(user.id)?.lastError : getSettings().globalImapLastError;
	const lastPolledAt = () => kind === 'user' ? getEmailProcessingConfig(user.id)?.lastPolledAt : getSettings().globalImapLastPolledAt;
	const poll = () => kind === 'user' ? pollUserInbox(user.id) : pollGlobalInbox();
	const source = (uid: number) => ({ source: Buffer.from(travelMime(user.email, [
		`Message-ID: <${user.id}-${uid}@example.com>`, 'Auto-Submitted: auto-generated'
	])) });
	for (const method of Object.values(imap)) if (typeof method !== 'boolean') method.mockReset();
	imap.usable = true;
	const release = vi.fn();
	imap.getMailboxLock.mockResolvedValue({ release });
	imap.search.mockResolvedValue([3, 1, 2]);
	imap.logout.mockResolvedValue(undefined);
	return { user, cursor, lastError, lastPolledAt, poll, source, release };
}

test.each(['user', 'global'] as const)('%s poll resumes at low UIDs after switching mailboxes', async (kind) => {
	const { user, cursor, lastError, lastPolledAt, poll, source } = pollingInbox(kind, 45000);
	if (kind === 'user') saveEmailProcessingConfig(user.id, { ...inboundConfig, imapMailbox: 'Travel' });
	else updateSettings({ globalImapMailbox: 'Travel' });
	expect(cursor()).toBeNull();
	const checkpoints: Array<number | null | undefined> = [];
	imap.fetchOne.mockImplementation(async (uid: number) => {
		checkpoints.push(cursor());
		return uid === 2 ? false : source(uid);
	});
	await expect(poll()).resolves.toEqual({ processed: 2, imported: 2 });
	expect(checkpoints).toEqual([null, 1, 2]);
	expect(cursor()).toBe(3);
	expect(lastError()).toBeNull();
	expect(lastPolledAt()).toBeTruthy();
	expect(imap.getMailboxLock).toHaveBeenCalledWith('Travel');
	expect(imap.search).toHaveBeenCalledWith({ seen: false }, { uid: true });
	expect(imap.messageFlagsAdd.mock.calls).toEqual([[1, ['\\Seen'], { uid: true }], [3, ['\\Seen'], { uid: true }]]);
	expect(imap.logout).toHaveBeenCalledOnce();
	expect(imap.close).not.toHaveBeenCalled();
});

test.each(['user', 'global'] as const)('%s poll advances past a poison UID on a usable socket', async (kind) => {
	const { user, cursor, lastError, poll, source } = pollingInbox(kind);
	vi.spyOn(console, 'error').mockImplementation(() => undefined);
	imap.fetchOne.mockImplementation(async (uid: number) => {
		if (uid === 2) throw new Error('Could not fetch UID 2');
		return source(uid);
	});
	await expect(poll()).resolves.toEqual({ processed: 2, imported: 2 });
	expect(cursor()).toBe(3);
	expect(lastError()).toBe('Could not fetch UID 2');
	expect(listRecentEmailIngestions(user.id)).toHaveLength(2);
	expect(imap.logout).toHaveBeenCalledOnce();
	expect(imap.close).not.toHaveBeenCalled();
});

test.each(['user', 'global'] as const)('%s poll closes a wedged socket and ignores late fetch results', async (kind) => {
	const { user, cursor, lastError, lastPolledAt, poll, source, release } = pollingInbox(kind);
	vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
	const wedged = Promise.withResolvers<ReturnType<typeof source>>();
	const reachedWedge = Promise.withResolvers<void>();
	imap.fetchOne.mockImplementation(async (uid: number) => {
		if (uid === 1) return source(uid);
		reachedWedge.resolve();
		return wedged.promise;
	});
	const rejection = expect(poll()).rejects.toThrow('IMAP poll timed out');
	await reachedWedge.promise;
	expect(cursor()).toBe(1);
	await vi.advanceTimersByTimeAsync(IMAP_POLL_DEADLINE_MS);
	await rejection;
	expect(lastError()).toContain('IMAP poll timed out');
	expect(lastPolledAt()).toBeTruthy();
	expect(imap.close).toHaveBeenCalledOnce();
	expect(imap.logout).not.toHaveBeenCalled();

	wedged.resolve(source(2));
	await vi.advanceTimersByTimeAsync(0);
	expect(release).toHaveBeenCalledOnce();
	expect(cursor()).toBe(1);
	expect(listRecentEmailIngestions(user.id)).toHaveLength(1);
	expect(imap.messageFlagsAdd).toHaveBeenCalledOnce();
});

test.each(['user', 'global'] as const)('%s poll leaves the unfetched UID pending after a disconnect', async (kind) => {
	const { cursor, lastError, poll, source } = pollingInbox(kind);
	imap.fetchOne.mockImplementation(async (uid: number) => {
		if (uid === 1) return source(uid);
		imap.usable = false;
		throw new Error('Connection dropped');
	});
	await expect(poll()).rejects.toThrow('Connection dropped');
	expect(cursor()).toBe(1);
	expect(lastError()).toBe('Connection dropped');
	expect(imap.close).toHaveBeenCalledOnce();
	expect(imap.logout).not.toHaveBeenCalled();
});

function emailSettingsEvent(userId: number, fields: Record<string, string> = {}) {
	return {
		locals: { user: validateOAuthUser(userId) },
		request: new Request('https://roamarr.test/profile/email_processing', { method: 'POST', body: new URLSearchParams(fields) }),
		cookies: { set: vi.fn() },
		getClientAddress: () => '203.0.113.40'
	} as unknown as Parameters<typeof actions.save>[0];
}

async function loadEmailSettings(userId: number) {
	const loaded = await load(emailSettingsEvent(userId) as unknown as Parameters<typeof load>[0]);
	if (!loaded) throw new Error('email settings did not load');
	return loaded as NonNullable<Awaited<ReturnType<typeof load>>> & ComponentProps<typeof InboundPage>['data'];
}

function patchEmailSettings(userId: number, fields: Record<string, unknown>) {
	return PATCH({
		locals: { user: validateOAuthUser(userId) },
		request: new Request('https://roamarr.test/api/mobile/email-processing', { method: 'PATCH', body: JSON.stringify(fields) })
	} as Parameters<typeof PATCH>[0]);
}

test('web rejects missing, blank, and explicitly cleared passwords while IMAP is enabled', async () => {
	const user = makeUser(db());
	updateSettings({ allowUserImap: true });
	const fields = { section: 'inbound', enabled: 'on', imapHost: 'imap.example.com', imapUsername: user.email };
	const invalid = { status: 400, data: { error: 'IMAP host, username, and password are required' } };
	await expect(actions.save(emailSettingsEvent(user.id, fields))).resolves.toMatchObject(invalid);
	await expect(actions.save(emailSettingsEvent(user.id, { ...fields, imapPassword: '' }))).resolves.toMatchObject(invalid);
	saveEmailProcessingConfig(user.id, { ...inboundConfig, imapUsername: user.email });
	await expect(actions.save(emailSettingsEvent(user.id, { ...fields, clearImapPassword: 'on' }))).resolves.toMatchObject(invalid);
	expect(getEmailProcessingConfig(user.id)?.imapPasswordSet).toBe(true);
	db().updateTable(userEmailProcessingConfigs).set({ last_uid: 12n }).executeSync();
	await expect(actions.save(emailSettingsEvent(user.id, { section: 'inbound', clearImapPassword: 'on' }))).rejects.toMatchObject({ status: 303 });
	expect(getEmailProcessingConfig(user.id)).toMatchObject({ imapPasswordSet: false, enabled: false, lastUid: 12 });
});

test.each([{ clearImapPassword: true }, { imapPassword: null }])('mobile validates and preserves stored IMAP credentials (%j)', async (clear) => {
	const user = makeUser(db());
	updateSettings({ allowUserImap: true });
	const fields = { section: 'inbound', enabled: true, imapHost: 'imap.example.com', imapUsername: user.email };
	for (const values of [fields, { ...fields, imapPassword: '' }]) {
		const response = await patchEmailSettings(user.id, values);
		expect(response.status).toBe(400);
		expect(await response.json()).toEqual({ error: 'IMAP host, username, and password are required' });
	}
	expect((await patchEmailSettings(user.id, { ...fields, imapPassword: 'stored' })).status).toBe(200);
	expect((await patchEmailSettings(user.id, { ...fields, ...clear })).status).toBe(400);
	expect((await patchEmailSettings(user.id, { ...fields, imapPassword: '' })).status).toBe(200);
	expect(getEmailProcessingConfig(user.id)?.imapPasswordSet).toBe(true);
	expect((await patchEmailSettings(user.id, { ...fields, enabled: false, ...clear })).status).toBe(200);
	expect(getEmailProcessingConfig(user.id)?.imapPasswordSet).toBe(false);
});

test.each([
	{ credentials: { aiToken: 'stored' }, clear: { clearAiToken: true }, flag: 'aiTokenSet', message: 'API/subscription key is required' },
	{ credentials: { aiTokenUrl: 'https://auth.example/token', aiClientId: 'client', aiClientSecret: 'stored' },
		clear: { aiClientSecret: null }, flag: 'aiClientSecretSet', message: 'OAuth requires token URL, client ID, and client secret' }
])('mobile rejects clearing a required parser credential ($flag)', async ({ credentials, clear, flag, message }) => {
	const user = makeUser(db());
	updateSettings({ allowUserParsingProviders: true });
	const fields = { section: 'parsing', ...parserConfig, aiToken: undefined, ...credentials };
	expect((await patchEmailSettings(user.id, fields)).status).toBe(200);
	const response = await patchEmailSettings(user.id, { ...fields, ...clear });
	expect(response.status).toBe(400);
	expect(await response.json()).toEqual({ error: message });
	expect(getEmailProcessingConfig(user.id)).toHaveProperty(flag, true);
});

test('ingestion history is newest-first, limited, and scoped to the signed-in user', async () => {
	const user = makeUser(db());
	const other = makeUser(db());
	const date = '2027-05-03T10:00:00.000Z';
	for (let index = 0; index < 27; index++) {
		db().insertInto(emailIngestions).values({
			id: BigInt(1000 + index), user_id: BigInt(user.id), message_id: `history-${index}`,
			subject: `Email ${index}`, status: 'ignored', trip_id: null, error: null,
			created_at: index === 0 ? '2027-05-04T10:00:00.000Z' : date
		}).executeSync();
	}

	const items = listRecentEmailIngestions(user.id);
	expect(items).toHaveLength(25);
	expect(items.map((item) => item.id)).toEqual([1000, ...Array.from({ length: 24 }, (_, index) => 1026 - index)]);
	expect(listRecentEmailIngestions(user.id, 0)).toEqual([items[0]]);
	expect(listRecentEmailIngestions(user.id, 500)).toHaveLength(27);
	expect(listRecentEmailIngestions(other.id)).toEqual([]);
	expect(deleteEmailIngestion(other.id, 1000)).toBe(false);
	const data = await loadEmailSettings(user.id);
	expect(data.ingestions).toEqual(items);
	await expect(actions.deleteIngestion(emailSettingsEvent(other.id, { id: '1000' }))).resolves.toMatchObject({
		status: 404, data: { error: 'Email record not found' }
	});
	await expect(actions.deleteIngestion(emailSettingsEvent(user.id, { id: '2.5' }))).resolves.toMatchObject({ status: 400 });
	const event = emailSettingsEvent(user.id, { id: '1000' });
	await expect(actions.deleteIngestion(event)).rejects.toMatchObject({ status: 303, location: '/profile/email_processing' });
	expect(event.cookies.set).toHaveBeenCalledWith('flash', 'Email record removed.', expect.any(Object));
	expect(listRecentEmailIngestions(user.id)[0]?.id).toBe(1026);
});

test.each([
	{ provider: 'User', inbox: 'global', imported: true, updateConfig: true },
	{ provider: 'Global', inbox: 'user', imported: false, updateConfig: true },
	{ provider: 'Global', inbox: 'global', imported: true, updateConfig: false }
] as const)('$provider parser failures produce safe history for $inbox ingestion (imported=$imported)', async ({
	provider, inbox, imported, updateConfig
}) => {
	const user = makeUser(db());
	saveEmailProcessingConfig(user.id, { ...inboundConfig, ...parserConfig, aiEnabled: provider === 'User', aiClientSecret: 'private-client-secret' });
	updateSettings({
		allowUserParsingProviders: true, globalAiEnabled: provider === 'Global',
		globalAiBaseUrl: parserConfig.aiBaseUrl, globalAiModel: parserConfig.aiModel, globalAiToken: encrypt('global-private-key')
	});
	vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('private-key private-client-secret global-private-key ABC123 private message body'));
	const stderr = vi.spyOn(console, 'error').mockImplementation(() => undefined);
	const mail = await simpleParser(imported ? travelMime(user.email, ['Auto-Submitted: auto-generated'])
		: mime(['Subject: Hello', 'Auto-Submitted: auto-generated'], 'private message body'));
	const row = db().selectFrom(userEmailProcessingConfigs).where(eq(userEmailProcessingConfigs.user_id, BigInt(user.id))).executeSync()[0];
	expect(await processInboxMessage(user.id, row, mail, 'safe-fallback', inbox)).toBe(imported);
	const diagnostic = `${provider} AI parser failed (AI parser request failed); used local parser.`;
	expect(listRecentEmailIngestions(user.id)).toMatchObject([{ error: diagnostic, status: imported ? 'imported' : 'ignored' }]);
	expect(getEmailProcessingConfig(user.id)?.lastError).toBe(updateConfig ? diagnostic : null);
	expect(stderr.mock.calls).toEqual([[`[email-processing] ${provider.toLowerCase()} AI parser failed:`, 'AI parser request failed']]);
});

test('user polling keeps the parser fallback warning after a successful import', async () => {
	const { user, poll, source, lastError } = pollingInbox('user');
	saveEmailProcessingConfig(user.id, { ...inboundConfig, ...parserConfig });
	updateSettings({ allowUserParsingProviders: true });
	vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 503 }));
	vi.spyOn(console, 'error').mockImplementation(() => undefined);
	imap.search.mockResolvedValue([1]);
	imap.fetchOne.mockResolvedValue(source(1));
	await expect(poll()).resolves.toMatchObject({ imported: 1 });
	expect(lastError()).toBe('User AI parser failed (AI parser returned 503); used local parser.');
});

test.each([
	[new Error('OAuth token endpoint returned 401'), 'OAuth token endpoint returned 401'],
	[new Error('AI parser returned 503'), 'AI parser returned 503'],
	[new Error('AI parser returned 503\nprivate-key'), 'AI parser request failed'],
	[new SyntaxError('Unexpected text private-key'), 'AI parser returned invalid JSON'],
	[new DOMException('sensitive', 'TimeoutError'), 'AI parser request timed out'],
	[new DOMException('sensitive', 'AbortError'), 'AI parser request timed out']
])('parser diagnostics expose only allowed messages (%s)', (error, expected) => {
	expect(safeAiErrorMessage(error)).toBe(expected);
});

const parserResult = {
	isTravel: true, tripName: 'Tokyo trip', type: 'flight' as const, title: 'Sample flight', startAt: '2027-05-03T10:30:00-07:00'
};

test('the parser test uses saved user settings, returns errors directly, and makes no database writes', async () => {
	const user = makeUser(db());
	const event = emailSettingsEvent(user.id);
	resetRateLimit();
	updateSettings({ allowUserParsingProviders: true, globalAiEnabled: true, globalAiBaseUrl: 'https://global.example/v1' });
	await expect(testUserAiParser(user.id)).rejects.toThrow('AI parser is not enabled. Save your AI parser settings first.');
	saveEmailProcessingConfig(user.id, { ...inboundConfig, ...parserConfig });
	const counts = () => [
		db().selectFrom(trips).selectCount().executeSync(),
		db().selectFrom(segments).selectCount().executeSync(),
		db().selectFrom(emailIngestions).selectCount().executeSync()
	];
	const before = counts();
	const configBefore = getEmailProcessingConfig(user.id);
	const fetchMock = vi.spyOn(globalThis, 'fetch')
		.mockResolvedValueOnce(aiResponse(parserResult))
		.mockResolvedValueOnce(aiResponse(parserResult))
		.mockResolvedValueOnce(new Response('sensitive response', { status: 503 }))
		.mockResolvedValueOnce(new Response('sensitive response', { status: 502 }));

	await expect(testUserAiParser(user.id)).resolves.toMatchObject(parserResult);
	await expect(actions.testParser(event)).resolves.toMatchObject({ parserTest: { ok: true, result: parserResult } });
	await expect(testUserAiParser(user.id)).rejects.toThrow('AI parser returned 503');
	await expect(actions.testParser(event)).resolves.toMatchObject({
		status: 400, data: { parserTest: { ok: false, error: 'AI parser returned 502' } }
	});
	expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(Array(4).fill('https://parser.example/v1/chat/completions'));
	expect(fetchMock.mock.calls[0]?.[1]?.body).toContain('SAMPLE123');
	expect(counts()).toEqual(before);
	expect(getEmailProcessingConfig(user.id)).toEqual(configBefore);
});

test('the parser test action honors the administrator gate and rate limit', async () => {
	const user = makeUser(db());
	const event = emailSettingsEvent(user.id);
	resetRateLimit();
	updateSettings({ allowUserParsingProviders: false });
	await expect(actions.testParser(event)).resolves.toMatchObject({ status: 403 });
	updateSettings({ allowUserParsingProviders: true });
	for (let i = 0; i < DEFAULT_MAX_ATTEMPTS; i++) {
		expect(checkRateLimit(event.getClientAddress(), 'profile_email_processing_test_parser').allowed).toBe(true);
	}
	await expect(actions.testParser(event)).resolves.toMatchObject({ status: 429, data: { retryAfter: expect.any(Number) } });
});

test('email settings render history, saved credential controls, and parser test results on the server', async () => {
	const user = makeUser(db());
	const date = '2027-05-03T10:30:00.000Z';
	updateSettings({ allowUserImap: true, allowUserSmtp: true, allowUserParsingProviders: true });
	saveEmailProcessingConfig(user.id, { ...inboundConfig, ...parserConfig, smtpPassword: 'stored-smtp-password' });
	db().updateTable(userEmailProcessingConfigs).set({ last_polled_at: date }).executeSync();
	const data = await loadEmailSettings(user.id);
	expect(render(InboundPage, { props: { data, form: null } }).body).toContain('No processed emails yet.');
	const inbound = render(InboundPage, { props: { form: null, data: {
		...data, ingestions: [
			{ id: 1, subject: 'Flight', tripId: 12, createdAt: date, status: 'imported', error: null },
			{ id: 2, subject: null, tripId: null, createdAt: date, status: 'ignored', error: 'Used local parser.' },
			{ id: 3, subject: 'Hotel', tripId: null, createdAt: date, status: 'failed', error: 'Could not import.' }
		]
	} } }).body;
	expect(inbound).toContain('Last checked: 2027-05-03 10:30 AM');
	expect(inbound).not.toContain(date);
	for (const content of ['name="clearImapPassword"', 'Recent emails', '<table', 'badge-green', 'badge-slate', 'badge-red',
		'2027-05-03 10:30 AM', '(No subject)', 'href="/trips/12"', 'Used local parser.', 'action="?/deleteIngestion"', '>Remove</button>']) {
		expect(inbound).toContain(content);
	}
	expect(inbound).not.toContain('>Retry</button>');

	const config = data.config!;
	const disabled = render(InboundPage, { props: { data: { ...data, config: { ...config, enabled: false } }, form: null } }).body;
	expect(disabled).toContain('name="clearImapPassword"');
	expect(disabled).not.toContain('name="imapPassword"');

	for (const useImapForSmtp of [true, false]) {
		const sender = render(SenderPage, { props: {
			data: { ...data, config: { ...config, useImapForSmtp } } satisfies ComponentProps<typeof SenderPage>['data'],
			form: null
		} }).body;
		expect(sender).toContain('name="clearSmtpPassword"');
		if (useImapForSmtp) expect(sender).not.toContain('name="smtpPassword"');
		else expect(sender).toContain('name="smtpPassword"');
	}

	const success = render(ParsingPage, { props: {
		data: data satisfies ComponentProps<typeof ParsingPage>['data'],
		form: { parserTest: { ok: true as const, result: parserResult } }
	} }).body;
	expect(success).toContain('formaction="?/testParser"');
	expect(success).toContain('>Test parser</button>');
	expect(success).toContain('notice-success');
	expect(success).toMatch(/<pre[^>]*>[\s\S]*"tripName": "Tokyo trip"/);
	const failure = render(ParsingPage, { props: {
		data,
		form: { parserTest: { ok: false as const, error: 'AI parser returned 503' } }
	} }).body;
	expect(failure).toMatch(/notice-error[^>]*>AI parser returned 503/);
});
