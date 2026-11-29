import { error, json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { requireUser } from '$lib/server/auth';
import { requireViewableTrip } from '$lib/server/ownership';
import { getExpenseById } from '$lib/server/repositories/expensesRepo';
import { addAttachment, listAttachments } from '$lib/server/tripExpenseAttachments';

const expenseId = (value: string) => { const id = Number(value); if (!Number.isSafeInteger(id) || id < 1) throw error(400, 'Invalid expense id'); return id; };

export const GET: RequestHandler = ({ params, locals }) => {
	const user = requireUser(locals), id = expenseId(params.id), expense = getExpenseById(id);
	if (!expense) throw error(404, 'Expense not found');
	requireViewableTrip(user.id, expense.tripId);
	return json({ rows: listAttachments(id).map((row) => ({ id: row.id, filename: row.filename, contentType: row.contentType, sizeBytes: row.sizeBytes })) });
};

export const POST: RequestHandler = async ({ params, request, locals }) => {
	const user = requireUser(locals), id = expenseId(params.id), form = await request.formData(), file = form.get('file');
	if (!(file instanceof File)) throw error(400, 'File required');
	const result = await addAttachment(user.id, id, file);
	return json({ id: result.link.id, filename: result.attachment.filename }, { status: 201 });
};
