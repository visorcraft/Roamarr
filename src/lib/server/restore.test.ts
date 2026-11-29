import { test, expect, beforeEach, afterEach } from 'vitest';
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import mongreldb from '@visorcraft/mongreldb';
import type { Database as NativeDatabase } from '@visorcraft/mongreldb/native.js';
import { KitDatabase } from '@visorcraft/mongreldb-kit';
import { freshDbDir, freshPlainDbDir } from '../../../tests/helpers';
import { schema } from './db/mongrelSchema';
import { migrations as initialMigrations } from './db/mongrelMigrations/0001_initial';

const NativeDatabaseClass = (mongreldb as unknown as { Database: typeof NativeDatabase }).Database;
import {
	applyPendingRestore,
	findAttachmentsDirectory,
	findMongrelDbDirectory,
	getAttachmentsPath,
	getRestoreMarkerPath,
	readRestoreMarker,
	validateRestoredDirectory,
	writeRestoreMarker
} from './restore';

const CRED_USER = 'restore-user';
const CRED_PASS = 'restore-pass';
const templatePassphrase = process.env.ROAMARR_SECRET;
let credentialedTemplateDir: string | null = null;

let testRoot: string;
let originalDatabasePath: string | undefined;
let originalAttachmentsPath: string | undefined;
let originalSecret: string | undefined;
let originalDatabaseUser: string | undefined;
let originalDatabasePass: string | undefined;

function removeOnExit(dir: string) {
	process.once('exit', () => {
		try {
			rmSync(dir, { recursive: true, force: true });
		} catch {
			// best-effort cleanup
		}
	});
}

function credentialedTemplate(): string {
	if (credentialedTemplateDir) return credentialedTemplateDir;
	if (!templatePassphrase) throw new Error('ROAMARR_SECRET must be set');
	const dir = mkdtempSync(join(tmpdir(), 'roamarr-cred-template-'));
	removeOnExit(dir);
	const kit = KitDatabase.createEncryptedWithCredentialsSync(
		dir,
		schema,
		templatePassphrase,
		CRED_USER,
		CRED_PASS
	);
	kit.migrateSync(schema, initialMigrations);
	kit.close();
	credentialedTemplateDir = dir;
	return dir;
}

function makeCredentialedDbDir(name: string): string {
	const dir = join(testRoot, name);
	cpSync(credentialedTemplate(), dir, { recursive: true });
	return dir;
}

function validationError(dir: string): string {
	try {
		validateRestoredDirectory(dir);
	} catch (err) {
		return err instanceof Error ? err.message : String(err);
	}
	throw new Error('expected validateRestoredDirectory to throw');
}

beforeEach(() => {
	testRoot = join(tmpdir(), `roamarr-restore-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
	mkdirSync(testRoot, { recursive: true });
	originalDatabasePath = process.env.DATABASE_PATH;
	originalAttachmentsPath = process.env.ATTACHMENTS_PATH;
	originalSecret = process.env.ROAMARR_SECRET;
	originalDatabaseUser = process.env.DATABASE_USER;
	originalDatabasePass = process.env.DATABASE_PASS;
	delete process.env.DATABASE_USER;
	delete process.env.DATABASE_PASS;
});

afterEach(() => {
	rmSync(testRoot, { recursive: true, force: true });
	if (originalDatabasePath === undefined) delete process.env.DATABASE_PATH;
	else process.env.DATABASE_PATH = originalDatabasePath;
	if (originalAttachmentsPath === undefined) delete process.env.ATTACHMENTS_PATH;
	else process.env.ATTACHMENTS_PATH = originalAttachmentsPath;
	if (originalSecret === undefined) delete process.env.ROAMARR_SECRET;
	else process.env.ROAMARR_SECRET = originalSecret;
	if (originalDatabaseUser === undefined) delete process.env.DATABASE_USER;
	else process.env.DATABASE_USER = originalDatabaseUser;
	if (originalDatabasePass === undefined) delete process.env.DATABASE_PASS;
	else process.env.DATABASE_PASS = originalDatabasePass;
});

function makeDir(name: string, sentinel: string): string {
	const dir = join(testRoot, name);
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, `${sentinel}.txt`), sentinel);
	return dir;
}

function makeDbDir(name = 'roamarr-db'): string {
	// Clone the per-process migrated template: creating a full-schema database
	// from scratch per test is slow enough to time out under parallel workers.
	return freshDbDir(join(testRoot, name));
}

test('getAttachmentsPath defaults to a directory inside the database directory', () => {
	const dbPath = join(testRoot, 'roamarr-db');
	expect(getAttachmentsPath(dbPath)).toBe(join(dbPath, 'attachments'));
});

test('getAttachmentsPath respects ATTACHMENTS_PATH', () => {
	const dbPath = join(testRoot, 'roamarr-db');
	process.env.ATTACHMENTS_PATH = join(testRoot, 'custom-attachments');
	expect(getAttachmentsPath(dbPath)).toBe(join(testRoot, 'custom-attachments'));
});

test('validateRestoredDirectory accepts a valid migrated MongrelDB directory', () => {
	const dir = makeDbDir();
	expect(() => validateRestoredDirectory(dir)).not.toThrow();
	expect(() => validateRestoredDirectory(dir)).not.toThrow();
});

test('validateRestoredDirectory rejects a missing settings table', () => {
	const dir = join(testRoot, 'empty-db');
	const db = NativeDatabaseClass.createEncrypted(dir, process.env.ROAMARR_SECRET!);
	db.createTable('other_table', {
		columns: [{ id: 1, name: 'x', ty: 5, primaryKey: true, nullable: false }],
		indexes: []
	});
	db.close();
	expect(() => validateRestoredDirectory(dir)).toThrow('missing required tables');
});

test('validateRestoredDirectory accepts an encrypted database with the matching ROAMARR_SECRET', () => {
	const dir = makeDbDir('encrypted-ok');
	expect(() => validateRestoredDirectory(dir)).not.toThrow();
});

test('validateRestoredDirectory rejects a backup encrypted with a different ROAMARR_SECRET', () => {
	const dir = makeDbDir('wrong-secret');
	process.env.ROAMARR_SECRET = 'wrong-secret-value';
	const message = validationError(dir);
	expect(message).toMatch(/ROAMARR_SECRET/);
	expect(message).not.toMatch(/no catalog found/i);
	expect(message).not.toMatch(/database already exists/i);
});

test('validateRestoredDirectory requires ROAMARR_SECRET', () => {
	const dir = makeDbDir('missing-secret');
	delete process.env.ROAMARR_SECRET;
	expect(() => validateRestoredDirectory(dir)).toThrow(/ROAMARR_SECRET/);
});

test('validateRestoredDirectory rejects an unencrypted database', () => {
	const dir = freshPlainDbDir(join(testRoot, 'plain-db'));
	const message = validationError(dir);
	expect(message).toMatch(/not encrypted/i);
	expect(message).toMatch(/ROAMARR_SECRET/);
});

test('validateRestoredDirectory accepts a credentialed backup when the secret and credentials match', () => {
	const dir = makeCredentialedDbDir('cred-ok');
	process.env.ROAMARR_SECRET = templatePassphrase;
	process.env.DATABASE_USER = CRED_USER;
	process.env.DATABASE_PASS = CRED_PASS;
	expect(() => validateRestoredDirectory(dir)).not.toThrow();
});

test('validateRestoredDirectory requires credentials for a credentialed backup', () => {
	const dir = makeCredentialedDbDir('cred-missing');
	process.env.ROAMARR_SECRET = templatePassphrase;
	delete process.env.DATABASE_USER;
	delete process.env.DATABASE_PASS;
	const message = validationError(dir);
	expect(message).toMatch(/requires database credentials/i);
	expect(message).toMatch(/DATABASE_USER/);
	expect(message).toMatch(/DATABASE_PASS/);
});

test('validateRestoredDirectory rejects credentialed backups opened with the wrong password', () => {
	const dir = makeCredentialedDbDir('cred-wrong-pass');
	process.env.ROAMARR_SECRET = templatePassphrase;
	process.env.DATABASE_USER = CRED_USER;
	process.env.DATABASE_PASS = 'wrong-pass';
	const message = validationError(dir);
	expect(message).toMatch(/DATABASE_USER \/ DATABASE_PASS credentials do not match the backup/);
	expect(message).not.toMatch(/no catalog found/i);
	expect(message).not.toMatch(/database already exists/i);
});

test('validateRestoredDirectory rejects a partial database credential environment', () => {
	const dir = makeCredentialedDbDir('cred-partial');
	process.env.ROAMARR_SECRET = templatePassphrase;
	process.env.DATABASE_USER = CRED_USER;
	delete process.env.DATABASE_PASS;
	expect(() => validateRestoredDirectory(dir)).toThrow(
		'DATABASE_USER and DATABASE_PASS must both be set.'
	);
});

test('validateRestoredDirectory rejects a credentialed backup encrypted with a different ROAMARR_SECRET', () => {
	const dir = makeCredentialedDbDir('cred-wrong-secret');
	process.env.ROAMARR_SECRET = 'wrong-secret-value';
	process.env.DATABASE_USER = CRED_USER;
	process.env.DATABASE_PASS = CRED_PASS;
	const message = validationError(dir);
	expect(message).toMatch(/could not be decrypted with the current ROAMARR_SECRET/);
	expect(message).not.toMatch(/no catalog found/i);
	expect(message).not.toMatch(/database already exists/i);
});

test('validateRestoredDirectory rejects database credentials for a backup that does not use them', () => {
	const dir = makeDbDir('no-creds');
	process.env.DATABASE_USER = CRED_USER;
	process.env.DATABASE_PASS = CRED_PASS;
	const message = validationError(dir);
	expect(message).toMatch(/does not use database credentials/i);
	expect(message).toMatch(/DATABASE_USER/);
	expect(message).toMatch(/DATABASE_PASS/);
});

test('write and read restore marker', () => {
	const dbPath = join(testRoot, 'roamarr-db');
	const extractedDb = join(testRoot, 'extracted-db');
	const extractedAttachments = join(testRoot, 'extracted-attachments');
	writeRestoreMarker(extractedDb, extractedAttachments, dbPath);

	const markerPath = getRestoreMarkerPath(dbPath);
	expect(existsSync(markerPath)).toBe(true);
	expect(readRestoreMarker(dbPath)).toEqual({
		databasePath: extractedDb,
		attachmentsPath: extractedAttachments
	});
});

test('applyPendingRestore replaces the current database directory', () => {
	const currentDb = makeDbDir('current-db');
	const restoredDb = makeDbDir('restored-db');

	writeFileSync(join(restoredDb, 'marker.txt'), 'restored');
	writeRestoreMarker(restoredDb, undefined, currentDb);

	applyPendingRestore(currentDb);

	expect(existsSync(join(currentDb, 'marker.txt'))).toBe(true);
	expect(readRestoreMarker(currentDb)).toBeNull();
});

test('applyPendingRestore also replaces the attachments directory', () => {
	const currentDb = makeDbDir('current-db');
	const currentAttachments = join(testRoot, 'current-attachments');
	process.env.ATTACHMENTS_PATH = currentAttachments;
	mkdirSync(currentAttachments, { recursive: true });
	writeFileSync(join(currentAttachments, 'old.txt'), 'old');

	const restoredDb = makeDbDir('restored-db');
	const restoredAttachments = join(testRoot, 'restored-attachments');
	mkdirSync(restoredAttachments, { recursive: true });
	writeFileSync(join(restoredAttachments, 'new.txt'), 'new');

	writeRestoreMarker(restoredDb, restoredAttachments, currentDb);
	applyPendingRestore(currentDb);

	expect(existsSync(join(currentAttachments, 'new.txt'))).toBe(true);
	expect(existsSync(join(currentAttachments, 'old.txt'))).toBe(false);
	expect(existsSync(`${currentDb}.old`)).toBe(true);
	expect(existsSync(`${currentAttachments}.old`)).toBe(true);
});


test('applyPendingRestore refuses to start when the restored attachments directory is missing', () => {
	const currentDb = makeDir('current-db', 'old');
	const currentAttachments = makeDir('current-attachments', 'old');
	process.env.ATTACHMENTS_PATH = currentAttachments;
	const restoredDb = makeDir('restored-db', 'new');

	writeRestoreMarker(restoredDb, join(testRoot, 'missing-attachments'), currentDb);

	expect(() => applyPendingRestore(currentDb)).toThrow('Restored directory not found');
	expect(existsSync(join(currentDb, 'old.txt'))).toBe(true);
	expect(existsSync(join(currentDb, 'new.txt'))).toBe(false);
	expect(existsSync(join(restoredDb, 'new.txt'))).toBe(true);
	expect(existsSync(join(currentAttachments, 'old.txt'))).toBe(true);
	expect(existsSync(`${currentDb}.old`)).toBe(false);
	expect(readRestoreMarker(currentDb)).not.toBeNull();
});

test('applyPendingRestore refuses to start when a restored path is a regular file', () => {
	const currentDb = makeDir('current-db', 'old');
	const currentAttachments = makeDir('current-attachments', 'old');
	process.env.ATTACHMENTS_PATH = currentAttachments;
	const restoredDb = makeDir('restored-db', 'new');
	const fileSource = join(testRoot, 'attachments-file');
	writeFileSync(fileSource, 'not a directory');

	writeRestoreMarker(restoredDb, fileSource, currentDb);

	expect(() => applyPendingRestore(currentDb)).toThrow('Restored path is not a directory');
	expect(existsSync(join(currentDb, 'old.txt'))).toBe(true);
	expect(existsSync(join(currentDb, 'new.txt'))).toBe(false);
	expect(existsSync(join(restoredDb, 'new.txt'))).toBe(true);
	expect(existsSync(join(currentAttachments, 'old.txt'))).toBe(true);
	expect(existsSync(`${currentDb}.old`)).toBe(false);
	expect(readRestoreMarker(currentDb)).not.toBeNull();
});

test('applyPendingRestore refuses to start when the restored database directory is missing', () => {
	const currentDb = makeDir('current-db', 'old');

	writeRestoreMarker(join(testRoot, 'missing-db'), undefined, currentDb);

	expect(() => applyPendingRestore(currentDb)).toThrow('Restored directory not found');
	expect(existsSync(join(currentDb, 'old.txt'))).toBe(true);
	expect(existsSync(`${currentDb}.old`)).toBe(false);
	expect(readRestoreMarker(currentDb)).not.toBeNull();
});

test('applyPendingRestore rolls the database back when the attachments swap fails', () => {
	const currentDb = makeDir('current-db', 'old');
	const restoredDb = makeDir('restored-db', 'new');
	const restoredAttachments = makeDir('restored-attachments', 'new');

	const blocker = join(testRoot, 'blocker');
	writeFileSync(blocker, 'not a directory');
	process.env.ATTACHMENTS_PATH = join(testRoot, 'blocker', 'attachments');

	writeRestoreMarker(restoredDb, restoredAttachments, currentDb);

	expect(() => applyPendingRestore(currentDb)).toThrow();
	expect(existsSync(join(currentDb, 'old.txt'))).toBe(true);
	expect(existsSync(join(currentDb, 'new.txt'))).toBe(false);
	expect(existsSync(join(restoredDb, 'new.txt'))).toBe(true);
	expect(existsSync(`${currentDb}.old`)).toBe(false);
	expect(readRestoreMarker(currentDb)).not.toBeNull();
});

test('findMongrelDbDirectory locates the database inside an extracted root', () => {
	const dbDir = makeDbDir('roamarr-db');
	const found = findMongrelDbDirectory(testRoot);
	expect(found).toBe(dbDir);
});

test('findAttachmentsDirectory locates the attachments inside an extracted root', () => {
	const attachmentsDir = join(testRoot, 'attachments');
	mkdirSync(attachmentsDir, { recursive: true });
	expect(findAttachmentsDirectory(testRoot)).toBe(attachmentsDir);
});
