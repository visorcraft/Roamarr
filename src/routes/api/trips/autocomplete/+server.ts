import { error, json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { requireUser } from '$lib/server/auth';
import { checkRateLimit } from '$lib/server/rateLimit';
import { listViewableTrips } from '$lib/server/sharing';
import { parseTableParams } from '$lib/tableParams';

export const GET: RequestHandler = async ({ url, locals, getClientAddress }) => {
	const u = requireUser(locals);
	const limit = checkRateLimit(getClientAddress(), 'api:trips:autocomplete');
	if (!limit.allowed) throw error(429, 'Too many requests');

	const q = (url.searchParams.get('q') ?? '').trim().toLowerCase();
	const { page, limit: pageLimit } = parseTableParams(url);
	const all = listViewableTrips(u.id);
	const filtered = q
		? all.filter((t) => {
				const destination = 'destination' in t ? (t.destination ?? '') : '';
				return (
					t.name.toLowerCase().includes(q) ||
					destination.toLowerCase().includes(q) ||
					(t.destinationCityName ?? '').toLowerCase().includes(q)
				);
			})
		: all;
	const trips = filtered.slice((page - 1) * pageLimit, page * pageLimit).map((t) => ({
		id: t.id,
		label: t.name,
		secondary: [t.destinationCityName, t.destinationCountryCode, t.startDate, t.endDate]
			.filter(Boolean)
			.join(' · ')
	}));
	return json({ trips, total: filtered.length });
};
