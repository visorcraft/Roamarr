import { json, type RequestHandler } from '@sveltejs/kit';
import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { getBootError, isMissingSecret } from '$lib/server/boot';
import { getDatabasePath } from '$lib/server/db/paths';
import { isSchedulerRunning } from '$lib/server/scheduler';

export const GET: RequestHandler = () => {
	let dbOk = false;
	try {
		const path = getDatabasePath();
		dbOk = existsSync(path) && statSync(path).isDirectory() && existsSync(join(path, 'CATALOG'));
	} catch {
		dbOk = false;
	}

	const schedulerOk = isSchedulerRunning();
	const ok = dbOk && schedulerOk && !isMissingSecret() && !getBootError();

	return json(
		{ ok, db: dbOk, scheduler: schedulerOk },
		{ status: ok ? 200 : 503, headers: { 'Cache-Control': 'no-store' } }
	);
};
