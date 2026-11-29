import { requireAdmin } from '$lib/server/auth';
import type { PageServerLoad } from './$types';

export interface AuditLogFilters {
	userId: string;
	action: string;
	entityType: string;
	from: string;
	to: string;
}

export const load: PageServerLoad = ({ locals, url }) => {
	requireAdmin(locals);
	const filters: AuditLogFilters = {
		userId: url.searchParams.get('userId') ?? '',
		action: url.searchParams.get('action') ?? '',
		entityType: url.searchParams.get('entityType') ?? '',
		from: url.searchParams.get('from') ?? '',
		to: url.searchParams.get('to') ?? ''
	};
	return { filters };
};
