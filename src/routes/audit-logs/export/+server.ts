import { error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { requireAdmin } from '$lib/server/auth';
import { exportAuditLogsCsv } from '$lib/server/audit';
import { checkRateLimit } from '$lib/server/rateLimit';
import { parsePositiveInteger, parseIsoDateParam } from '$lib/server/auditParams';

export const GET: RequestHandler = ({ locals, url, getClientAddress }) => {
	requireAdmin(locals);
	const limit = checkRateLimit(getClientAddress(), 'api:audit-logs:export');
	if (!limit.allowed) {
		throw error(429, `Rate limited. Try again in ${limit.retryAfter ?? 1} seconds.`);
	}

	const userId = parsePositiveInteger(url.searchParams.get('userId'));
	const action = url.searchParams.get('action') ?? '';
	const entityType = url.searchParams.get('entityType') ?? '';
	const search = url.searchParams.get('search') ?? '';
	const parsedFrom = parseIsoDateParam(url.searchParams.get('from'), 'from');
	const parsedTo = parseIsoDateParam(url.searchParams.get('to'), 'to');
	const csv = exportAuditLogsCsv({
		userId,
		action: action || undefined,
		entityType: entityType || undefined,
		search: search || undefined,
		from: parsedFrom,
		to: parsedTo
	});
	return new Response(csv, {
		headers: {
			'Content-Type': 'text/csv; charset=utf-8',
			'Content-Disposition': 'attachment; filename="audit-logs.csv"',
			'Cache-Control': 'private, no-store'
		}
	});
};
