import { error, json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { requireUser } from '$lib/server/auth';
import { exportTripsCsv, exportTripsJson } from '$lib/server/export';
import { importTrips, parseCsv, parseJson } from '$lib/server/import';
import { canReadPrivateDetails, hasScope } from '$lib/server/mcpTools/context';
import { checkRateLimit } from '$lib/server/rateLimit';

export const GET: RequestHandler = ({ url, locals }) => {
	const user = requireUser(locals);
	const format = url.searchParams.get('format') === 'csv' ? 'csv' : 'json';
	const options = !locals.oauth
		? { includePrivateDetails: true, includeMailHolds: true }
		: {
				includePrivateDetails: canReadPrivateDetails(locals.oauth.scopes),
				includeMailHolds: hasScope(locals.oauth.scopes, 'mail-holds:read')
			};
	const body = format === 'csv' ? exportTripsCsv(user.id, options) : exportTripsJson(user.id, options);
	return new Response(body, {
		headers: {
			'Content-Type': format === 'csv' ? 'text/csv; charset=utf-8' : 'application/json; charset=utf-8',
			'Content-Disposition':
				format === 'csv'
					? 'attachment; filename="roamarr-trips.csv"'
					: 'attachment; filename="roamarr-trips.json"',
			'Cache-Control': 'private, no-store'
		}
	});
};

export const POST: RequestHandler = async ({ request, locals, getClientAddress }) => {
	const user = requireUser(locals);
	const limit = checkRateLimit(getClientAddress(), 'trips:import', { maxAttempts: 5, windowMs: 60_000 });
	if (!limit.allowed) throw error(429, 'Too many requests');
	let form: FormData;
	try {
		form = await request.formData();
	} catch {
		throw error(400, 'Invalid form data');
	}
	const file = form.get('file');
	const format = String(form.get('format') ?? 'json');
	const dryRun = form.get('dryRun') === 'true';
	if (!(file instanceof File)) throw error(400, 'File required');
	if (file.size > 5 * 1024 * 1024) throw error(400, 'Import file must be 5 MB or smaller');
	if (format !== 'json' && format !== 'csv') throw error(400, 'Format must be json or csv');
	let parsed: ReturnType<typeof parseJson>;
	try {
		const text = await file.text();
		parsed = format === 'csv' ? parseCsv(text) : parseJson(text);
	} catch (e) {
		throw error(400, e instanceof Error && e.message ? e.message : 'Invalid import file');
	}
	return json(importTrips(user.id, parsed, dryRun), { headers: { 'Cache-Control': 'private, no-store' } });
};
