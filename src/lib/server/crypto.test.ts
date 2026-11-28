import { describe, test, it, expect } from 'vitest';
import { encrypt, decrypt, validateSecretFormat } from './crypto';

const validSecret = 'dGVzdC1zZWNyZXQtMzJieXRlcy0wMTIzNDU2Nzg5YWI=';

describe('crypto key', () => {
	it('returns a 32-byte buffer for aesKey', async () => {
		const { aesKey } = await import('./crypto');
		expect(aesKey()).toBeInstanceOf(Buffer);
		expect(aesKey().length).toBe(32);
	});
});

describe('validateSecretFormat', () => {
	it('accepts a base64 32-byte value', () => {
		const result = validateSecretFormat(validSecret);
		expect(result.ok).toBe(true);
	});

	it('rejects a non-base64 string', () => {
		const result = validateSecretFormat('not-valid-base64!!!');
		expect(result.ok).toBe(false);
	});

	it.each([
		['trailing garbage', `${validSecret}!!!`],
		['trailing newline', `${validSecret}\n`],
		['embedded whitespace', `dGVz ${validSecret.slice(4)}`],
		['embedded punctuation', `dGVz!${validSecret.slice(4)}`],
		['non-canonical padding bits', `${validSecret.slice(0, -2)}J=`]
	])('rejects a 32-byte secret with %s', (_description, secret) => {
		expect(Buffer.from(secret, 'base64')).toEqual(Buffer.from(validSecret, 'base64'));
		expect(validateSecretFormat(secret).ok).toBe(false);
	});

	it('rejects a base64 value that is not 32 bytes', () => {
		const result = validateSecretFormat('dGVzdA==');
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.error).toContain('32-byte');
	});
});

test.each(['passport-42', ''])('round-trips %j', (plain) => {
	expect(decrypt(encrypt(plain))).toBe(plain);
});

test('uses a fresh nonce per call', () => {
	expect(encrypt('same')).not.toBe(encrypt('same'));
});

test('rejects tampered ciphertext', () => {
	const [version, nonce, payload] = encrypt('secret').split('.');
	const data = Buffer.from(payload, 'base64');
	data[0] ^= 1;
	expect(() => decrypt(`${version}.${nonce}.${data.toString('base64')}`)).toThrow();
});

test('rejects extra encrypted blob segments', () => {
	expect(() => decrypt(`${encrypt('secret')}.extra`)).toThrow('invalid encrypted blob format');
});

test('rejects an encrypted blob with a truncated tag', () => {
	const [version, nonce, payload] = encrypt('').split('.');
	const truncated = Buffer.from(payload, 'base64').subarray(0, 12).toString('base64');
	expect(() => decrypt(`${version}.${nonce}.${truncated}`)).toThrow('invalid encrypted blob format');
});

test.each([8, 16])('rejects an encrypted blob with a %i-byte nonce', (size) => {
	const [version, , payload] = encrypt('secret').split('.');
	const nonce = Buffer.alloc(size).toString('base64');
	expect(() => decrypt(`${version}.${nonce}.${payload}`)).toThrow('invalid encrypted blob format');
});

test('rejects invalid base64 in either encrypted blob field', () => {
	const [version, nonce, payload] = encrypt('secret').split('.');
	expect(() => decrypt(`${version}.${nonce}!.${payload}`)).toThrow('invalid encrypted blob format');
	expect(() => decrypt(`${version}.${nonce}.${payload}!`)).toThrow('invalid encrypted blob format');
});
