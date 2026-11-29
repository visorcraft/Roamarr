import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

// The target project root (where package.json + package-lock.json + the
// license data file live) defaults to cwd. Tests override via BUMP_ROOT.
const root = process.env.BUMP_ROOT ?? process.cwd();
const packagePath = path.join(root, 'package.json');
const lockPath = path.join(root, 'package-lock.json');

// The credits generator lives next to this script — its location is fixed
// relative to the bump script itself, not the project being bumped.
const here = path.dirname(fileURLToPath(import.meta.url));
const creditsScript = path.join(here, 'generate-license-data.mjs');

const arg = process.argv[2] ?? 'patch';
const pkg = JSON.parse(readFileSync(packagePath, 'utf8'));
const current = pkg.version;
if (typeof current !== 'string' || !/^\d+\.\d+\.\d+/.test(current)) {
	throw new Error(`package.json version "${current}" is not plain semver x.y.z`);
}

let next;
if (/^\d+\.\d+\.\d+(?:[-+].*)?$/.test(arg)) {
	next = arg;
} else if (arg === 'major' || arg === 'minor' || arg === 'patch') {
	const [maj, min, pat] = current.split('.').map((n) => Number.parseInt(n, 10));
	next = arg === 'major' ? `${maj + 1}.0.0` : arg === 'minor' ? `${maj}.${min + 1}.0` : `${maj}.${min}.${pat + 1}`;
} else {
	throw new Error(`usage: node scripts/bump-version.mjs [patch|minor|major|x.y.z]`);
}

pkg.version = next;
writeFileSync(packagePath, `${JSON.stringify(pkg, null, '\t')}\n`);

function updateLockVersions(raw, version) {
	// The optional colon distinguishes property names from string values.
	const tokens = /("(?:[^"\\]|\\[\s\S])*")([\t\r\n ]*:)?|[{}\[\],]/g;
	const parentKeys = [];
	const replacement = JSON.stringify(version);
	let key;
	let updated = '';
	let offset = 0;

	for (const match of raw.matchAll(tokens)) {
		const [token, literal, colon] = match;
		if (colon) {
			key = JSON.parse(literal);
			continue;
		}

		if (token === '{' || token === '[') {
			// Array elements cannot match an object property in either path.
			parentKeys.push(token === '{' ? key : undefined);
		} else if (token === '}' || token === ']') {
			parentKeys.pop();
		} else if (literal && key === 'version') {
			const atRoot = parentKeys.length === 1;
			const atRootPackage =
				parentKeys.length === 3 && parentKeys[1] === 'packages' && parentKeys[2] === '';
			if (atRoot || atRootPackage) {
				const { index } = match;
				updated += raw.slice(offset, index) + replacement;
				offset = index + literal.length;
			}
		}
		key = undefined;
	}

	return updated + raw.slice(offset);
}

// Rewrite only the string values at version and packages[""].version so
// dependency versions and the rest of the lockfile stay byte-for-byte intact.
if (existsSync(lockPath)) {
	const lockRaw = readFileSync(lockPath, 'utf8');
	const replaced = updateLockVersions(lockRaw, next);
	if (replaced !== lockRaw) {
		writeFileSync(lockPath, replaced);
	}
}

// Regenerate credits so source.packageVersion + lockfileSha256 match.
const credits = spawnSync(process.execPath, [creditsScript], { cwd: root, stdio: 'inherit' });
if (credits.status !== 0) {
	process.exit(credits.status ?? 1);
}

console.log(`Bumped ${current} → ${next}`);
