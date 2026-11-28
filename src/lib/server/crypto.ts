import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

export function validateSecretFormat(secret: string): { ok: true } | { ok: false; error: string } {
	const raw = Buffer.from(secret, 'base64');
	if (raw.length !== 32 || raw.toString('base64') !== secret) {
		return {
			ok: false,
			error: `ROAMARR_SECRET must be a 32-byte value in canonical base64 (got ${raw.length} decoded bytes). Generate one with: openssl rand -base64 32`
		};
	}
	return { ok: true };
}

let cached: Buffer | null = null;

function key(): Buffer {
	if (cached) return cached;
	const secret = process.env.ROAMARR_SECRET;
	if (!secret) throw new Error('ROAMARR_SECRET is required');
	const validation = validateSecretFormat(secret);
	if (!validation.ok) throw new Error(validation.error);
	cached = Buffer.from(secret, 'base64');
	return cached;
}

export function aesKey(): Buffer {
	return key();
}

export function encrypt(plain: string): string {
	const nonce = randomBytes(12);
	const c = createCipheriv('aes-256-gcm', key(), nonce);
	const ct = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
	const tag = c.getAuthTag();
	return `v1.${nonce.toString('base64')}.${Buffer.concat([ct, tag]).toString('base64')}`;
}

export function decrypt(blob: string): string {
	const parts = blob.split('.');
	if (parts.length !== 3) throw new Error('invalid encrypted blob format');
	const [v, nB, dataB] = parts;
	if (v !== 'v1') throw new Error('unsupported crypto version');
	const nonce = Buffer.from(nB, 'base64');
	const data = Buffer.from(dataB, 'base64');
	if (
		nonce.length !== 12 ||
		data.length < 16 ||
		nonce.toString('base64') !== nB ||
		data.toString('base64') !== dataB
	) {
		throw new Error('invalid encrypted blob format');
	}
	const tag = data.subarray(data.length - 16);
	const ct = data.subarray(0, data.length - 16);
	const d = createDecipheriv('aes-256-gcm', key(), nonce, { authTagLength: 16 });
	d.setAuthTag(tag);
	return Buffer.concat([d.update(ct), d.final()]).toString('utf8');
}
