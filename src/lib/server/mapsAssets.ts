import { randomBytes } from 'node:crypto';
import { createWriteStream, existsSync, statSync } from 'node:fs';
import { mkdir, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { getDatabasePath } from './paths';

// NASA "Blue Marble: Next Generation" (topography + bathymetry), public domain.
// The 5400x2700 single file is ~2.5MB and decodes safely in the browser without any
// server-side image processing. Swap this URL for a higher-resolution equirectangular
// day map if you later add downscaling tooling; everything else stays the same.
// NASA moved Earth Observatory to science.nasa.gov: the old eoimages.gsfc.nasa.gov host no
// longer answers, and the same file (same name, 2,566,770 bytes) is served from assets.science.nasa.gov.
export const MAP_TEXTURE_URL =
	'https://assets.science.nasa.gov/content/dam/science/esd/eo/images/bmng/bmng-topography-bathymetry/december/world.topo.bathy.200412.3x5400x2700.jpg';

const TEXTURE_TIMEOUT_MS = 5 * 60 * 1000;
export const MAX_MAP_TEXTURE_BYTES = 25 * 1024 * 1024;

export function getMapsAssetDir(): string {
	// Lives beside the database and attachments so it persists across container rebuilds.
	return path.join(path.dirname(getDatabasePath()), 'maps');
}

export function textureFilePath(): string {
	return path.join(getMapsAssetDir(), 'earth-day.jpg');
}

export function hasMapTexture(): boolean {
	return existsSync(textureFilePath());
}

export function mapTextureImportedAt(): string | null {
	try {
		return statSync(textureFilePath()).mtime.toISOString();
	} catch {
		return null;
	}
}

export async function importMapTexture(url = MAP_TEXTURE_URL): Promise<void> {
	const dir = getMapsAssetDir();
	await mkdir(dir, { recursive: true });
	const finalPath = textureFilePath();
	const tmpPath = `${finalPath}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`;
	const controller = new AbortController();
	const timeout = setTimeout(() => controller.abort(), TEXTURE_TIMEOUT_MS);
	try {
		const res = await fetch(url, { redirect: 'follow', signal: controller.signal });
		if (!res.ok) throw new Error(`Texture download failed: ${res.status} ${res.statusText}`);
		const contentLength = Number(res.headers.get('content-length'));
		const sizeError = 'Texture download exceeds maximum allowed size';
		if (Number.isFinite(contentLength) && contentLength > MAX_MAP_TEXTURE_BYTES) {
			void res.body?.cancel().catch(() => {});
			throw new Error(sizeError);
		}
		if (!res.body) throw new Error('Texture download returned no body');
		const jpegError = 'Texture download is not a valid JPEG image';
		const jpegPrefix = Buffer.from([0xff, 0xd8, 0xff]);
		const prefix = Buffer.alloc(jpegPrefix.length);
		let totalBytes = 0;
		await pipeline(
			// Node/DOM ReadableStream types differ; cast is required (mirrors geonames.ts).
			Readable.fromWeb(res.body as unknown as import('node:stream/web').ReadableStream),
			new Transform({
				transform(chunk: Buffer, _encoding, callback) {
					const offset = totalBytes;
					totalBytes += chunk.length;
					if (totalBytes > MAX_MAP_TEXTURE_BYTES) return callback(new Error(sizeError));
					if (offset < prefix.length) {
						chunk.copy(prefix, offset, 0, prefix.length - offset);
						if (totalBytes >= prefix.length && !prefix.equals(jpegPrefix)) {
							return callback(new Error(jpegError));
						}
					}
					callback(null, chunk);
				},
				flush(callback) {
					callback(totalBytes < prefix.length ? new Error(jpegError) : null);
				}
			}),
			createWriteStream(tmpPath)
		);
		await rename(tmpPath, finalPath);
	} catch (e) {
		controller.abort();
		await rm(tmpPath, { force: true });
		throw e;
	} finally {
		clearTimeout(timeout);
	}
}
