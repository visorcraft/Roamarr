import { getSettings } from '$lib/server/settings';
import { countUnreadNotificationsForUser } from '$lib/server/repositories/remindersRepo';
import { appInfo } from '$lib/appInfo';
import { DEFAULT_THEME_ID, themeForId } from '$lib/themes';
import { DEFAULT_DATE_FORMAT, DEFAULT_DATETIME_FORMAT } from '$lib/dateFormat';
import type { LayoutServerLoad } from './$types';

export const load: LayoutServerLoad = ({ locals }) => {
	if (locals.missingSecret || locals.bootError) {
		const theme = themeForId(DEFAULT_THEME_ID);
		return {
			user: null,
			appName: appInfo.name,
			appVersion: appInfo.version,
			themeId: theme.id,
			themeColor: theme.themeColor,
			instanceName: 'Roamarr',
			allowRegistration: false,
			dateFormat: DEFAULT_DATE_FORMAT,
			datetimeFormat: DEFAULT_DATETIME_FORMAT,
			timeFormat: '24h' as const,
			timeZone: 'UTC',
			flash: locals.flash,
			unreadCount: 0
		};
	}

	const s = getSettings();
	const unreadCount = locals.user ? countUnreadNotificationsForUser(locals.user.id) : 0;
	const theme = themeForId(locals.user?.themeId);
	return {
		user: locals.user
			? { id: locals.user.id, email: locals.user.email, displayName: locals.user.displayName, role: locals.user.role, defaultCurrency: locals.user.defaultCurrency ?? s.defaultCurrency }
			: null,
		appName: appInfo.name,
		appVersion: appInfo.version,
		themeId: theme.id,
		themeColor: theme.themeColor,
		instanceName: s.instanceName,
		allowRegistration: s.allowRegistration,
		allowUserMcpClients: s.allowUserMcpClients,
		dateFormat: s.defaultDateFormat || 'yyyy-MM-dd',
		datetimeFormat: s.defaultDatetimeFormat || 'yyyy-MM-dd h:mm a',
		timeFormat: locals.user?.timeFormat ?? '24h',
		// Event timestamps are stored as UTC instants; show them in the user's zone (else the instance default).
		timeZone: locals.user?.timezone || s.defaultTimezone || 'UTC',
		flash: locals.flash,
		unreadCount
	};
};
