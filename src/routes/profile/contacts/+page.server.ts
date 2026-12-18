import { fail, isHttpError, redirect, type Actions } from '@sveltejs/kit';
import { requireUser } from '$lib/server/auth';
import { setFlash } from '$lib/server/flash';
import { checkRateLimit } from '$lib/server/rateLimit';
import { Validator } from '$lib/server/validation';
import {
	createEmergencyContact as addEmergencyContact,
	deleteEmergencyContact,
	listEmergencyContacts,
	updateEmergencyContact
} from '$lib/server/repositories/profileRepo';
import type { PageServerLoad } from './$types';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

type ContactActionResult = {
	error: string;
	errors?: Record<string, string>;
	formAction?: 'add' | 'update' | 'delete';
	contactId?: number;
	retryAfter?: number;
};

function actionFail(status: number, data: ContactActionResult) {
	return fail(status, data);
}

function clientIp(getClientAddress?: () => string): string {
	let ip = 'unknown';
	try {
		ip = getClientAddress?.() ?? 'unknown';
	} catch {
		/* ignore */
	}
	return ip;
}

function contactFields(v: Validator, f: FormData) {
	const name = v.requiredString(f.get('name'), 'name', { max: 200 });
	const relationship = v.optionalString(f.get('relationship'), 'relationship', { max: 100 });
	const phone = v.optionalString(f.get('phone'), 'phone', { max: 50 });
	const email = v.optionalString(f.get('email'), 'email', { max: 254 });
	if (email && !v.errors.email && !EMAIL_RE.test(email)) {
		v.addError('email', 'email must be a valid email address');
	}
	return {
		name: name ?? '',
		relationship,
		phone,
		email,
		isPrimary: f.get('isPrimary') === 'on'
	};
}

export const load: PageServerLoad = ({ locals }) => {
	const u = requireUser(locals);
	return { emergencyContacts: listEmergencyContacts(u.id) };
};

export const actions: Actions = {
	addEmergencyContact: async ({ request, locals, cookies, getClientAddress }) => {
		const u = requireUser(locals);
		const limit = checkRateLimit(clientIp(getClientAddress), 'profile_contacts:add');
		if (!limit.allowed) {
			return actionFail(429, { error: 'Too many attempts. Try again later.', retryAfter: limit.retryAfter });
		}
		const f = await request.formData();
		const v = new Validator();
		const input = contactFields(v, f);
		if (!v.ok()) {
			return actionFail(400, { error: v.formMessage(), errors: v.formErrors(), formAction: 'add' as const });
		}
		try {
			addEmergencyContact(u.id, input);
		} catch (e) {
			if (isHttpError(e)) throw e;
			return actionFail(400, { error: e instanceof Error ? e.message : 'Failed to add contact' });
		}
		setFlash(cookies, 'Emergency contact added.');
		throw redirect(303, '/profile/contacts');
	},
	updateEmergencyContact: async ({ request, locals, cookies, getClientAddress }) => {
		const u = requireUser(locals);
		const limit = checkRateLimit(clientIp(getClientAddress), 'profile_contacts:update');
		if (!limit.allowed) {
			return actionFail(429, { error: 'Too many attempts. Try again later.', retryAfter: limit.retryAfter });
		}
		const f = await request.formData();
		const v = new Validator();
		const id = v.positiveId(f.get('id'), 'id');
		const input = contactFields(v, f);
		if (!v.ok() || id == null) {
			return actionFail(400, {
				error: v.formMessage(),
				errors: v.formErrors(),
				formAction: 'update' as const,
				...(id != null ? { contactId: id } : {})
			});
		}
		try {
			updateEmergencyContact(id, u.id, input);
		} catch (e) {
			if (isHttpError(e)) throw e;
			return actionFail(400, { error: e instanceof Error ? e.message : 'Failed to update contact' });
		}
		setFlash(cookies, 'Emergency contact updated.');
		throw redirect(303, '/profile/contacts');
	},
	deleteEmergencyContact: async ({ request, locals, cookies, getClientAddress }) => {
		const u = requireUser(locals);
		const limit = checkRateLimit(clientIp(getClientAddress), 'profile_contacts:delete');
		if (!limit.allowed) {
			return actionFail(429, { error: 'Too many attempts. Try again later.', retryAfter: limit.retryAfter });
		}
		const f = await request.formData();
		const v = new Validator();
		const id = v.positiveId(f.get('id'), 'id');
		if (!v.ok() || id == null) {
			return actionFail(400, {
				error: v.formMessage(),
				errors: v.formErrors(),
				formAction: 'delete' as const,
				...(id != null ? { contactId: id } : {})
			});
		}
		try {
			deleteEmergencyContact(id, u.id);
		} catch (e) {
			if (isHttpError(e)) throw e;
			return actionFail(400, { error: e instanceof Error ? e.message : 'Failed to delete contact' });
		}
		setFlash(cookies, 'Emergency contact deleted.');
		throw redirect(303, '/profile/contacts');
	}
};
