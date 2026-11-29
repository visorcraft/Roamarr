import { createHmac } from 'node:crypto';
import { test, expect, vi, beforeEach } from 'vitest';

const ctx = vi.hoisted(() => ({ kit: null as never }));
vi.mock('./db', async () => {
	const { freshDb } = await import('../../../tests/helpers');
	Object.assign(ctx, freshDb());
	return ctx;
});
const sent = vi.hoisted(() => [] as Array<Record<string, unknown>>);
vi.mock('nodemailer', () => ({
	default: {
		createTransport: () => ({ sendMail: async (m: Record<string, unknown>) => sent.push(m) })
	}
}));
const fetches = vi.hoisted(() => [] as Array<{ url: string; init: RequestInit }>);
vi.stubGlobal('fetch', async (url: string | URL | Request, init?: RequestInit) => {
	fetches.push({ url: String(url), init: init ?? {} });
	return new Response('ok', { status: 200 });
});

import { absoluteNotificationLink, deliver, isAllowedWebhookTarget, isAllowedWebhookUrl, isValidNtfyServerUrl, isValidNtfyTopic, sendMail, setWebhookDnsLookupForTests, withDeadline, SMTP_SEND_DEADLINE_MS } from './notify';
import { SMTP_SOCKET_TIMEOUT_MS } from './smtpConfig';
import { notifications } from './db/mongrelSchema';
import { listNotificationsForUser } from './repositories/remindersRepo';
import * as usersRepo from './repositories/usersRepo';
import { decrypt, encrypt } from './crypto';
import { getSettings, updateSettings } from './settings';
import { upsertUserSmtpOverride } from './smtpConfig';

beforeEach(() => {
	setWebhookDnsLookupForTests(async () => [{ address: '93.184.216.34', family: 4 }]);
});

type MakeUserOver = Partial<import('./repositories/usersRepo').CreateUserInput> & {
	email_notifications?: boolean;
	webhook_notifications?: boolean;
};

function makeUser(over: MakeUserOver = {}) {
	const n = Math.random().toString(36).slice(2);
	return usersRepo.createUser({
		email: over.email ?? `u-${n}@x.c`,
		password_hash: 'x',
		display_name: over.display_name ?? `U${n}`,
		calendar_token: null,
		calendar_token_expires_at: null,
		email_notifications: over.email_notifications ?? true,
		webhook_notifications: over.webhook_notifications ?? true,
		...over
	} as import('./repositories/usersRepo').CreateUserInput);
}

async function withOrigin(origin: string | undefined, run: () => void | Promise<void>) {
	const previous = process.env.ORIGIN;
	try {
		if (origin === undefined) delete process.env.ORIGIN;
		else process.env.ORIGIN = origin;
		await run();
	} finally {
		if (previous === undefined) delete process.env.ORIGIN;
		else process.env.ORIGIN = previous;
	}
}

test('keeps absolute HTTP(S) links without a configured origin', () => withOrigin(undefined, () => {
	for (const link of ['http://roamarr.example/trips/42', 'https://roamarr.example/trips/42?tab=budget#top']) {
		expect(absoluteNotificationLink(link)).toBe(link);
		expect(absoluteNotificationLink(` ${link} `)).toBe(link);
	}
	expect(absoluteNotificationLink()).toBeUndefined();
	expect(absoluteNotificationLink('  ')).toBeUndefined();
}));

test.each(['https://roamarr.example', ' https://roamarr.example/ '])('resolves root-relative links with ORIGIN %j', (origin) => withOrigin(origin, () => {
	expect(absoluteNotificationLink(' /trips/42 ')).toBe('https://roamarr.example/trips/42');
	expect(absoluteNotificationLink('/trips/42?tab=budget#top')).toBe('https://roamarr.example/trips/42?tab=budget#top');
}));

test.each([undefined, '  ', 'invalid', 'file:///tmp'])('omits root-relative links with ORIGIN %j', (origin) => withOrigin(origin, () => {
	expect(absoluteNotificationLink('/trips/42')).toBeUndefined();
}));

test.each([
	'javascript:alert(1)', 'data:text/html,x', 'file:///etc/passwd', 'mailto:a@b.c',
	'//evil.com/x', '/\\evil.com/x', '/\t/evil.com/x', 'trips/42'
])('rejects external notification link %j', (link) => withOrigin('https://roamarr.example', () => {
	expect(absoluteNotificationLink(link)).toBeUndefined();
}));

test('always writes in-app; emails only when SMTP configured', async () => {
	const kit = (ctx as { kit: import('@visorcraft/mongreldb-kit').KitDatabase }).kit;
	const u = makeUser({ email: 'a@x.c', display_name: 'A' });
	await deliver(Number(u.id), { title: 'Hi', body: 'There' });
	expect(kit.selectFrom(notifications).executeSync().length).toBe(1);
	expect(sent.length).toBe(0);
	updateSettings({
		smtpHost: 'smtp.x',
		smtpPort: 587,
		smtpFrom: 'r@x.c',
		smtpPass: encrypt('pw')
	});
	await deliver(Number(u.id), { title: 'Hi2', body: 'There2' });
	expect(sent.length).toBe(1);
	expect(sent[0].to).toBe('a@x.c');
});

test('sends a labeled HTML link with a plain-text fallback', async () => {
	updateSettings({ smtpHost: 'smtp.x', smtpPort: 587, smtpFrom: 'r@x.c', smtpPass: encrypt('pw') });
	await sendMail('a@x.c', { title: 'Trip added', body: 'Roamarr added the trip.', link: 'https://roamarr.example/trips/1', linkLabel: 'View Trip' });
	expect(sent.at(-1)?.text).toContain('View Trip: https://roamarr.example/trips/1');
	expect(sent.at(-1)?.html).toContain('<a href="https://roamarr.example/trips/1">View Trip</a>');
});

test('sendMail resolves relative links, escapes HTML, and preserves optional headers', () => withOrigin('https://roamarr.example', async () => {
	updateSettings({ smtpHost: 'smtp.x', smtpPort: 587, smtpFrom: 'r@x.c', smtpPass: encrypt('pw') });
	const msg = { title: 'Trip added', body: `<script>&"'`, link: '/trips/42?tab=budget&view=all', linkLabel: 'View <trip>' };
	const headers = { 'Auto-Submitted': 'auto-replied' };
	expect(await sendMail('a@x.c', msg, undefined, { headers })).toBe(true);
	expect(sent.at(-1)).toMatchObject({
		text: `${msg.body}\n\nView <trip>: https://roamarr.example/trips/42?tab=budget&view=all`,
		html: '<p>&lt;script&gt;&amp;&quot;&#39;</p><p><a href="https://roamarr.example/trips/42?tab=budget&amp;view=all">View &lt;trip&gt;</a></p>',
		headers
	});
	await sendMail('a@x.c', msg);
	expect(sent.at(-1)).not.toHaveProperty('headers');
	await sendMail('a@x.c', msg, undefined, { headers: {} });
	expect(sent.at(-1)).not.toHaveProperty('headers');
}));

test('POSTs JSON to webhookUrl when configured', async () => {
	const u = makeUser({ email: 'b@x.c', display_name: 'B' });
	updateSettings({ webhookUrl: 'https://hooks.example.com/roamarr' });
	await deliver(Number(u.id), { title: 'T', body: 'B', link: 'https://r/l' });
	expect(fetches.length).toBe(1);
	expect(fetches[0].url).toBe('https://hooks.example.com/roamarr');
	expect(fetches[0].init.method).toBe('POST');
	expect(fetches[0].init.redirect).toBe('manual');
	const headers = fetches[0].init.headers as Record<string, string>;
	expect(headers['Content-Type']).toBe('application/json');
	expect(headers['X-Roamarr-Signature']).toMatch(/^[0-9a-f]{64}$/);
	expect(headers['X-Roamarr-Timestamp']).toMatch(/^\d+$/);
	expect(JSON.parse(fetches[0].init.body as string)).toEqual({
		title: 'T',
		body: 'B',
		link: 'https://r/l'
	});
});

test('respects user channel toggles', async () => {
	const kit = (ctx as { kit: import('@visorcraft/mongreldb-kit').KitDatabase }).kit;
	const u = makeUser({
		email: 't@x.c',
		display_name: 'T',
		email_notifications: false,
		webhook_notifications: false
	});
	updateSettings({
		smtpHost: 'smtp.x',
		smtpPort: 587,
		smtpFrom: 'r@x.c',
		smtpPass: encrypt('pw'),
		webhookUrl: 'https://hooks.example.com/roamarr'
	});
	const before = fetches.length;
	const beforeSent = sent.length;
	await deliver(Number(u.id), { title: 'T', body: 'B' });
	expect(kit.selectFrom(notifications).executeSync().length).toBeGreaterThan(0);
	expect(fetches.length).toBe(before);
	expect(sent.length).toBe(beforeSent);
});

test('skips webhook when webhookUrl is not set', async () => {
	const before = fetches.length;
	const u = makeUser({ email: 'c@x.c', display_name: 'C' });
	updateSettings({ webhookUrl: null });
	await deliver(Number(u.id), { title: 'T', body: 'B' });
	expect(fetches.length).toBe(before);
});

test('a complete enabled override sends from the user’s own address', async () => {
	const u = makeUser({ email: 'owner@x.c' });
	updateSettings({ smtpHost: 'admin.smtp', smtpPort: 587, smtpFrom: 'admin@x.c', smtpPass: encrypt('pw'), allowUserSmtp: true });
	upsertUserSmtpOverride(Number(u.id), {
		enabled: true, host: 'user.smtp', port: 587, security: 'starttls',
		username: 'me', password: 'secret', fromAddress: 'me@mine.c'
	});
	sent.length = 0;
	await deliver(Number(u.id), { title: 'T', body: 'B' });
	expect(sent.length).toBe(1);
	expect(sent[0].from).toBe('me@mine.c');
});

test('a disabled override falls back to admin SMTP', async () => {
	const u = makeUser({ email: 'owner2@x.c' });
	updateSettings({ smtpHost: 'admin.smtp', smtpPort: 587, smtpFrom: 'admin@x.c', smtpPass: encrypt('pw'), allowUserSmtp: true });
	upsertUserSmtpOverride(Number(u.id), {
		enabled: false, host: 'user.smtp', port: 587, security: 'starttls',
		username: 'me', password: 'secret', fromAddress: 'me@mine.c'
	});
	sent.length = 0;
	await deliver(Number(u.id), { title: 'T', body: 'B' });
	expect(sent.length).toBe(1);
	expect(sent[0].from).toBe('admin@x.c');
});

test('webhook URL validation blocks internal and non-HTTP targets', () => {
	expect(isAllowedWebhookUrl('https://hooks.example.com/roamarr')).toBe(true);
	expect(isAllowedWebhookUrl('http://hooks.example.com/roamarr')).toBe(true);
	expect(isAllowedWebhookUrl('ftp://hooks.example.com/roamarr')).toBe(false);
	expect(isAllowedWebhookUrl('https://localhost/webhook')).toBe(false);
	expect(isAllowedWebhookUrl('http://127.0.0.1/webhook')).toBe(false);
	expect(isAllowedWebhookUrl('http://10.0.0.1/webhook')).toBe(false);
	expect(isAllowedWebhookUrl('http://192.168.1.1/webhook')).toBe(false);
	expect(isAllowedWebhookUrl('http://172.16.0.1/webhook')).toBe(false);
	expect(isAllowedWebhookUrl('http://169.254.1.1/webhook')).toBe(false);
	expect(isAllowedWebhookUrl('https://user:pass@example.com/webhook')).toBe(false);
	expect(isAllowedWebhookUrl('not-a-url')).toBe(false);
});

test('skips webhook when webhookUrl points to a disallowed target', async () => {
	const u = makeUser({ email: 'd@x.c', display_name: 'D' });
	const before = fetches.length;
	updateSettings({ webhookUrl: 'http://localhost/admin' });
	await deliver(Number(u.id), { title: 'T', body: 'B' });
	expect(fetches.length).toBe(before);
});

test('webhook URL validation blocks IPv6 loopback, link-local, unique-local and IPv4-mapped literals', () => {
	expect(isAllowedWebhookUrl('http://[::1]/webhook')).toBe(false);
	expect(isAllowedWebhookUrl('http://[0:0:0:0:0:0:0:1]/webhook')).toBe(false);
	expect(isAllowedWebhookUrl('http://[::]/webhook')).toBe(false);
	expect(isAllowedWebhookUrl('http://[fe80::1]/webhook')).toBe(false);
	expect(isAllowedWebhookUrl('http://[FE80::1]:8443/webhook')).toBe(false);
	expect(isAllowedWebhookUrl('http://[febf::1]/webhook')).toBe(false);
	expect(isAllowedWebhookUrl('http://[fc00::1]/webhook')).toBe(false);
	expect(isAllowedWebhookUrl('http://[fd12:3456:789a::1]/webhook')).toBe(false);
	expect(isAllowedWebhookUrl('http://[fdff::1]/webhook')).toBe(false);
	expect(isAllowedWebhookUrl('http://[::ffff:127.0.0.1]/webhook')).toBe(false);
	expect(isAllowedWebhookUrl('http://[::ffff:7f00:1]/webhook')).toBe(false);
	expect(isAllowedWebhookUrl('http://[::ffff:10.0.0.1]/webhook')).toBe(false);
	expect(isAllowedWebhookUrl('http://[::ffff:a00:1]/webhook')).toBe(false);
	expect(isAllowedWebhookUrl('http://[::127.0.0.1]/webhook')).toBe(false);
	expect(isAllowedWebhookUrl('https://[2606:4700:4700::1111]/webhook')).toBe(true);
	expect(isAllowedWebhookUrl('http://[::ffff:8.8.8.8]/webhook')).toBe(true);
	expect(isAllowedWebhookUrl('http://[::ffff:808:808]/webhook')).toBe(true);
	expect(isAllowedWebhookUrl('http://[fbff::1]/webhook')).toBe(true);
	expect(isAllowedWebhookUrl('http://[fe00::1]/webhook')).toBe(true);
	expect(isAllowedWebhookUrl('http://[fe7f::1]/webhook')).toBe(true);
	expect(isAllowedWebhookUrl('http://[fec0::1]/webhook')).toBe(true);
});

test('webhook URL validation blocks loopback spellings and the unspecified address', () => {
	expect(isAllowedWebhookUrl('http://localhost./webhook')).toBe(false);
	expect(isAllowedWebhookUrl('http://LOCALHOST./webhook')).toBe(false);
	expect(isAllowedWebhookUrl('http://api.localhost/webhook')).toBe(false);
	expect(isAllowedWebhookUrl('http://0/webhook')).toBe(false);
	expect(isAllowedWebhookUrl('http://0.0.0.0/webhook')).toBe(false);
	expect(isAllowedWebhookUrl('http://0.0.0.1/webhook')).toBe(false);
	expect(isAllowedWebhookUrl('http://2130706433/webhook')).toBe(false);
	expect(isAllowedWebhookUrl('http://0x7f000001/webhook')).toBe(false);
	expect(isAllowedWebhookUrl('http://127.1/webhook')).toBe(false);
	expect(isAllowedWebhookUrl('http://1.1.1.1/webhook')).toBe(true);
	expect(isAllowedWebhookUrl('http://localhost.example.com/webhook')).toBe(true);
});

test('webhook URL validation keeps the RFC 1918 boundaries', () => {
	expect(isAllowedWebhookUrl('http://172.16.0.1/')).toBe(false);
	expect(isAllowedWebhookUrl('http://172.31.255.255/')).toBe(false);
	expect(isAllowedWebhookUrl('http://169.254.169.254/')).toBe(false);
	expect(isAllowedWebhookUrl('http://10.255.255.255/')).toBe(false);
	expect(isAllowedWebhookUrl('http://192.168.0.1/')).toBe(false);
	expect(isAllowedWebhookUrl('http://172.15.255.255/')).toBe(true);
	expect(isAllowedWebhookUrl('http://172.32.0.0/')).toBe(true);
	expect(isAllowedWebhookUrl('http://11.0.0.1/')).toBe(true);
	expect(isAllowedWebhookUrl('http://126.255.255.255/')).toBe(true);
	expect(isAllowedWebhookUrl('http://128.0.0.1/')).toBe(true);
	expect(isAllowedWebhookUrl('http://192.169.0.1/')).toBe(true);
	expect(isAllowedWebhookUrl('http://169.253.0.1/')).toBe(true);
});

test('webhook URL validation allows public hostnames that merely start with fc or fd', () => {
	expect(isAllowedWebhookUrl('https://fdroid.org/webhook')).toBe(true);
	expect(isAllowedWebhookUrl('https://fc-hooks.example.com/webhook')).toBe(true);
	expect(isAllowedWebhookUrl('https://fdn.example.com/webhook')).toBe(true);
});

test('skips webhook when webhookUrl is an IPv6 or loopback-spelling target', async () => {
	const u = makeUser({ email: 'e@x.c', display_name: 'E' });
	for (const webhookUrl of [
		'http://[::1]:3000/admin',
		'http://[fe80::1]/admin',
		'http://[fd00::1]:8080/admin',
		'http://localhost./admin',
		'http://0/admin'
	]) {
		const before = fetches.length;
		updateSettings({ webhookUrl });
		await deliver(Number(u.id), { title: 'T', body: 'B' });
		expect(fetches.length).toBe(before);
	}
});

test('withDeadline resolves when the wrapped promise settles first', async () => {
	await expect(withDeadline(Promise.resolve(42), 50, 'x')).resolves.toBe(42);
});

test('withDeadline rejects a hung promise with a labeled timeout', async () => {
	const never = new Promise<never>(() => {});
	await expect(withDeadline(never, 25, 'SMTP send')).rejects.toThrow(/SMTP send timed out after 25ms/);
});

test('SMTP send deadline stays above the socket timeout', () => {
	expect(SMTP_SEND_DEADLINE_MS).toBeGreaterThan(SMTP_SOCKET_TIMEOUT_MS);
});

test('deliver absorbs a failing channel so one outage does not fail the tick', async () => {
	const kit = (ctx as { kit: import('@visorcraft/mongreldb-kit').KitDatabase }).kit;
	const u = makeUser({ email: 'z@x.c', display_name: 'Z' });
	updateSettings({
		smtpHost: 'smtp.x',
		smtpPort: 587,
		smtpFrom: 'r@x.c',
		smtpPass: encrypt('pw'),
		webhookUrl: 'https://hooks.example.com/roamarr'
	});

	const originalFetch = globalThis.fetch;
	const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
	(globalThis as unknown as { fetch: typeof fetch }).fetch = async () => {
		throw new Error('webhook down');
	};
	try {
		// Must resolve (not throw) even though the webhook channel rejects.
		await deliver(Number(u.id), { title: 'T', body: 'B' });
		// In-app write still happened before the fan-out.
		expect(kit.selectFrom(notifications).executeSync().length).toBeGreaterThan(0);
		// SMTP channel still succeeded (not blocked by the webhook failure).
		expect(sent[sent.length - 1]?.to).toBe('z@x.c');
		// The channel failure was logged, not propagated.
		expect(errorSpy).toHaveBeenCalled();
	} finally {
		(globalThis as unknown as { fetch: typeof fetch }).fetch = originalFetch;
		errorSpy.mockRestore();
	}
});

test('ntfy server URL and topic validation', () => {
	expect(isValidNtfyServerUrl('https://ntfy.sh')).toBe(true);
	expect(isValidNtfyServerUrl('https://ntfy.example.com/base')).toBe(true);
	expect(isValidNtfyServerUrl('http://ntfy.sh')).toBe(false);
	expect(isValidNtfyServerUrl('https://user:pass@ntfy.sh')).toBe(false);
	expect(isValidNtfyServerUrl('not-a-url')).toBe(false);

	expect(isValidNtfyTopic('roamarr-alerts_2')).toBe(true);
	expect(isValidNtfyTopic('a'.repeat(64))).toBe(true);
	expect(isValidNtfyTopic('a'.repeat(65))).toBe(false);
	expect(isValidNtfyTopic('has space')).toBe(false);
	expect(isValidNtfyTopic('slash/topic')).toBe(false);
	expect(isValidNtfyTopic('')).toBe(false);
});

test.each([
	'https://localhost',
	'https://127.0.0.1',
	'https://169.254.169.254',
	'https://10.0.0.1',
	'https://[::1]',
	'https://[fd00::1]',
	'https://metadata.google.internal',
	'https://nas.local'
])('ntfy server URL validation rejects %s', (url) => {
	expect(isValidNtfyServerUrl(url)).toBe(false);
});

test('POSTs UTF-8 JSON to the default ntfy server when only a topic is configured', async () => {
	const u = makeUser({ email: 'n1@x.c', display_name: 'N1' });
	updateSettings({ webhookUrl: null, ntfyServerUrl: null, ntfyTopic: 'roamarr-alerts', ntfyToken: null });
	const before = fetches.length;
	await deliver(Number(u.id), { title: '東京 trip ✈️', body: 'Montréal → 東京 🧳', link: 'https://r/t/1' });
	expect(fetches.length).toBe(before + 1);
	const call = fetches.at(-1)!;
	expect(call.url).toBe('https://ntfy.sh');
	const request = new Request(call.url, call.init);
	expect(request.method).toBe('POST');
	expect(request.redirect).toBe('manual');
	expect(Object.fromEntries(request.headers)).toEqual({ 'content-type': 'application/json; charset=utf-8' });
	expect(await request.json()).toEqual({
		topic: 'roamarr-alerts',
		title: '東京 trip ✈️',
		message: 'Montréal → 東京 🧳',
		tags: ['airplane'],
		click: 'https://r/t/1'
	});
});

test('ntfy token is encrypted at rest and sent as a Bearer header', async () => {
	const u = makeUser({ email: 'n2@x.c', display_name: 'N2' });
	updateSettings({
		webhookUrl: null,
		ntfyServerUrl: 'https://ntfy.example.com',
		ntfyTopic: 'secure-topic',
		ntfyToken: encrypt('tk_secret')
	});
	const stored = getSettings().ntfyToken;
	expect(stored).toBeTruthy();
	expect(stored).not.toBe('tk_secret');
	expect(decrypt(stored!)).toBe('tk_secret');

	const before = fetches.length;
	await deliver(Number(u.id), { title: 'T', body: 'B', link: 'https://r/t/1' });
	expect(fetches.length).toBe(before + 1);
	const call = fetches.at(-1)!;
	expect(call.url).toBe('https://ntfy.example.com');
	const request = new Request(call.url, call.init);
	expect(request.method).toBe('POST');
	expect(Object.fromEntries(request.headers)).toEqual({
		'content-type': 'application/json; charset=utf-8',
		authorization: 'Bearer tk_secret'
	});
	expect(await request.json()).toEqual({
		topic: 'secure-topic', title: 'T', message: 'B', tags: ['airplane'], click: 'https://r/t/1'
	});
});

test('skips ntfy when the user disabled the channel or the topic is invalid', async () => {
	updateSettings({ webhookUrl: null, ntfyServerUrl: null, ntfyTopic: 'roamarr-alerts', ntfyToken: null });
	const off = makeUser({ email: 'n3@x.c', display_name: 'N3', ntfy_notifications: false });
	let before = fetches.length;
	await deliver(Number(off.id), { title: 'T', body: 'B' });
	expect(fetches.length).toBe(before);

	const on = makeUser({ email: 'n4@x.c', display_name: 'N4' });
	updateSettings({ ntfyTopic: 'bad topic!' });
	before = fetches.length;
	await deliver(Number(on.id), { title: 'T', body: 'B' });
	expect(fetches.length).toBe(before);

	// Clean up so no later suite in this process sees a configured topic.
	updateSettings({ ntfyTopic: null });
});

test.each([
	['https://169.254.169.254', { address: '93.184.216.34', family: 4 }],
	['https://ntfy.example.com', { address: '127.0.0.1', family: 4 }],
	['https://ntfy.example.com', { address: '169.254.169.254', family: 4 }],
	['https://ntfy.example.com', { address: 'fd00::1', family: 6 }],
	['https://ntfy.example.com', null]
] as const)('skips ntfy delivery to %s with DNS result %j', async (ntfyServerUrl, resolved) => {
	setWebhookDnsLookupForTests(async () => {
		if (!resolved) throw new Error('DNS failure');
		return [resolved];
	});
	const u = makeUser();
	updateSettings({ webhookUrl: null, ntfyServerUrl, ntfyTopic: 'secure-topic', ntfyToken: encrypt('tk_secret') });
	try {
		const before = fetches.length;
		await deliver(Number(u.id), { title: 'T', body: 'B' });
		expect(fetches.length).toBe(before);
	} finally {
		updateSettings({ ntfyServerUrl: null, ntfyTopic: null, ntfyToken: null });
	}
});

test('webhook URL validation blocks special-use hostnames and reserved ranges', () => {
	for (const url of [
		'https://metadata.google.internal/hook',
		'https://api.internal/hook',
		'https://nas.local/hook',
		'https://router.lan/hook',
		'http://ip6-localhost/hook',
		'http://100.64.0.1/hook',
		'http://224.0.0.1/hook',
		'http://[ff02::1]/hook',
		'http://[2001::1]/hook',
		'http://[64:ff9b::127.0.0.1]/hook',
		'http://[2002:7f00:1::1]/hook'
	]) {
		expect(isAllowedWebhookUrl(url)).toBe(false);
	}
});

test('isAllowedWebhookTarget rejects public-looking hostnames resolving to reserved addresses and fails closed on DNS errors', async () => {
	setWebhookDnsLookupForTests(async () => [{ address: '127.0.0.1', family: 4 }]);
	await expect(isAllowedWebhookTarget('https://public.example.com/hook')).resolves.toBe(false);

	setWebhookDnsLookupForTests(async () => [{ address: '169.254.169.254', family: 4 }]);
	await expect(isAllowedWebhookTarget('https://public.example.com/hook')).resolves.toBe(false);

	setWebhookDnsLookupForTests(async () => [{ address: 'fd00::1', family: 6 }]);
	await expect(isAllowedWebhookTarget('https://public.example.com/hook')).resolves.toBe(false);

	setWebhookDnsLookupForTests(async () => {
		throw new Error('DNS failure');
	});
	await expect(isAllowedWebhookTarget('https://public.example.com/hook')).resolves.toBe(false);
});

test('deliver skips the webhook channel when DNS resolution is reserved or fails', async () => {
	const u = makeUser({ email: 'dns@x.c', display_name: 'DNS' });
	updateSettings({ webhookUrl: 'https://public.example.com/hook' });
	const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
	try {
		setWebhookDnsLookupForTests(async () => [{ address: '127.0.0.1', family: 4 }]);
		let before = fetches.length;
		await deliver(Number(u.id), { title: 'T', body: 'B' });
		expect(fetches.length).toBe(before);

		setWebhookDnsLookupForTests(async () => [{ address: '169.254.169.254', family: 4 }]);
		before = fetches.length;
		await deliver(Number(u.id), { title: 'T', body: 'B' });
		expect(fetches.length).toBe(before);

		setWebhookDnsLookupForTests(async () => [{ address: 'fd00::1', family: 6 }]);
		before = fetches.length;
		await deliver(Number(u.id), { title: 'T', body: 'B' });
		expect(fetches.length).toBe(before);

		setWebhookDnsLookupForTests(async () => {
			throw new Error('DNS failure');
		});
		before = fetches.length;
		await deliver(Number(u.id), { title: 'T', body: 'B' });
		expect(fetches.length).toBe(before);
	} finally {
		errorSpy.mockRestore();
		updateSettings({ webhookUrl: null });
	}
});

test('non-2xx webhook and ntfy responses log an error while deliver resolves cleanly', async () => {
	const u = makeUser({ email: 'err@x.c', display_name: 'Err' });
	const originalFetch = globalThis.fetch;
	const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
	try {
		updateSettings({ webhookUrl: 'https://hooks.example.com/roamarr', ntfyServerUrl: null, ntfyTopic: null });
		(globalThis as unknown as { fetch: typeof fetch }).fetch = async () => new Response('err', { status: 500 });
		await deliver(Number(u.id), { title: 'T', body: 'B' });
		expect(errorSpy).toHaveBeenCalled();

		errorSpy.mockClear();
		updateSettings({ webhookUrl: null, ntfyServerUrl: null, ntfyTopic: 'roamarr-alerts' });
		(globalThis as unknown as { fetch: typeof fetch }).fetch = async () => new Response('redirect', { status: 302 });
		await deliver(Number(u.id), { title: 'T', body: 'B' });
		expect(errorSpy).toHaveBeenCalled();
	} finally {
		(globalThis as unknown as { fetch: typeof fetch }).fetch = originalFetch;
		errorSpy.mockRestore();
		updateSettings({ webhookUrl: null, ntfyTopic: null });
	}
});

test.each([
	{ origin: 'https://roamarr.example', externalLink: 'https://roamarr.example/trips/42' },
	{ origin: undefined, externalLink: undefined }
])('delivers a relative notification link with ORIGIN $origin', ({ origin, externalLink }) => withOrigin(origin, async () => {
	const userId = Number(makeUser().id);
	const webhookUrl = 'https://hooks.example.com/roamarr';
	const ntfyBase = 'https://ntfy.example.com/base';
	updateSettings({
		smtpHost: 'smtp.x', smtpPort: 587, smtpFrom: 'r@x.c', smtpPass: encrypt('pw'),
		webhookUrl, ntfyServerUrl: `${ntfyBase}/`, ntfyTopic: 'roamarr-alerts', ntfyToken: null
	});
	const markup = `<script>&"'`;
	const escaped = '&lt;script&gt;&amp;&quot;&#39;';
	const msg = { title: 'Trip added', body: markup, link: '/trips/42', linkLabel: markup };
	const beforeFetches = fetches.length;
	const beforeSent = sent.length;
	await deliver(userId, msg);
	expect(listNotificationsForUser(userId)).toMatchObject([{ link: '/trips/42' }]);

	expect(sent.length).toBe(beforeSent + 1);
	const mail = sent.at(-1)!;
	if (externalLink) {
		expect(mail.text).toBe(`${markup}\n\n${markup}: ${externalLink}`);
		expect(mail.html).toBe(`<p>${escaped}</p><p><a href="${externalLink}">${escaped}</a></p>`);
	} else {
		expect(mail.text).toBe(markup);
		expect(mail.html).toBeUndefined();
	}

	const calls = fetches.slice(beforeFetches);
	expect(calls).toHaveLength(2);
	const webhook = calls.find(({ url }) => url === webhookUrl)!;
	const body = webhook.init.body as string;
	expect(JSON.parse(body)).toEqual({ title: msg.title, body: msg.body, link: externalLink ?? null });
	const headers = new Headers(webhook.init.headers);
	const timestamp = headers.get('X-Roamarr-Timestamp');
	expect(timestamp).toMatch(/^\d+$/);
	expect(headers.get('X-Roamarr-Signature')).toBe(
		createHmac('sha256', process.env.ROAMARR_SECRET!).update(`${timestamp}.${body}`).digest('hex')
	);

	const ntfy = calls.find(({ url }) => url === ntfyBase)!;
	expect(ntfy.init.method).toBe('POST');
	const payload = JSON.parse(ntfy.init.body as string);
	expect(payload).toEqual({
		topic: 'roamarr-alerts', title: msg.title, message: msg.body, tags: ['airplane'],
		...(externalLink ? { click: externalLink } : {})
	});
}));
