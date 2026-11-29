import { test, expect } from './fixtures';
import { createTrip } from './helpers';

test('create a new trip', async ({ page }) => {
	const { name } = await createTrip(page);
	await expect(page.locator('h1')).toContainText(name);
});

test('bulk delete asks for confirmation before removing selected trips', async ({ page }) => {
	const stamp = Date.now();
	const nameA = `Bulk Del A ${stamp}`;
	const nameB = `Bulk Del B ${stamp}`;
	await createTrip(page, { name: nameA });
	await createTrip(page, { name: nameB });

	await page.goto(`/trips?q=${stamp}`, { waitUntil: 'networkidle' });
	await expect(page.getByText(nameA)).toBeVisible();
	await expect(page.getByText(nameB)).toBeVisible();

	await page.getByRole('button', { name: 'Bulk actions' }).click();
	await page.getByRole('checkbox', { name: `Select ${nameA}` }).check();
	await expect(page.getByText('1 selected', { exact: true })).toBeVisible();
	await page.getByRole('button', { name: 'Delete' }).click();

	const dialog = page.getByRole('dialog');
	await expect(dialog).toContainText('Delete 1 trip?');
	await dialog.getByRole('button', { name: 'Cancel' }).click();
	await expect(page.getByText(nameA)).toBeVisible();
	await expect(page.getByText(nameB)).toBeVisible();

	await page.getByRole('button', { name: 'Select all' }).click();
	await expect(page.getByText('2 selected', { exact: true })).toBeVisible();
	await page.getByRole('button', { name: 'Delete' }).click();
	await expect(dialog).toContainText('Delete 2 trips?');
	await dialog.getByRole('button', { name: 'Delete' }).click();

	await page.waitForURL(/\/trips\/?(?:\?.*)?$/);
	await page.goto(`/trips?q=${stamp}`, { waitUntil: 'networkidle' });
	await expect(page.getByText(nameA)).toHaveCount(0);
	await expect(page.getByText(nameB)).toHaveCount(0);
});

test('packing controls stay on the prep tab', async ({ page }) => {
	const { tripId } = await createTrip(page);
	await page.goto(`/trips/${tripId}?tab=prep#prep`, { waitUntil: 'load' });

	const addForm = page.locator('form[action="?/addChecklistItem"]');
	await expect(addForm).toBeVisible();
	await addForm.getByLabel('Checklist item').fill('Passport');
	await addForm.getByRole('button', { name: 'Add item' }).click();
	await expect(page.getByText('0 / 1 packed')).toBeVisible();
	await expect(page).toHaveURL(/tab=prep/);

	await page.getByRole('button', { name: 'Passport' }).click();
	await expect(page.getByText('1 / 1 packed')).toBeVisible();

	await page.getByRole('button', { name: 'Unpack all' }).click();
	await expect(page.getByText('0 / 1 packed')).toBeVisible();
	await page.getByRole('button', { name: 'Pack all' }).click();
	await expect(page.getByText('1 / 1 packed')).toBeVisible();
	await expect(page.getByRole('button', { name: 'Pack all' })).toBeDisabled();

	await addForm.getByLabel('Checklist item').fill('Charger');
	await addForm.getByRole('button', { name: 'Add item' }).click();
	await expect(page.getByText('1 / 2 packed')).toBeVisible();
	await page.getByRole('button', { name: 'Delete Charger' }).click();
	await expect(page.getByText('1 / 1 packed')).toBeVisible();

	const saveForm = page.locator('form[action="?/saveChecklistTemplate"]');
	await saveForm.getByLabel('Template name').fill('Weekend kit');
	await saveForm.getByRole('button', { name: 'Save as template' }).click();
	await expect(page.getByRole('option', { name: 'Weekend kit (1)' })).toBeAttached();

	await page.getByRole('button', { name: 'Apply template' }).click();
	await expect(page.getByText('1 / 1 packed')).toBeVisible();
	await expect(page.getByText('Passport')).toHaveCount(1);

	await page.getByRole('button', { name: 'Delete template Weekend kit' }).click();
	await page.getByRole('dialog').getByRole('button', { name: 'Confirm' }).click();
	await expect(page.getByLabel('Packing template')).toHaveCount(0);
	await expect(page).toHaveURL(/tab=prep#prep/);
});

test('documents tab stays active for direct links and document actions', async ({ page }) => {
	const { tripId } = await createTrip(page);
	await page.goto(`/trips/${tripId}?tab=documents#documents`, { waitUntil: 'load' });
	await expect(page.locator('#trip-tab-documents')).toHaveAttribute('aria-current', 'page');

	const galleryForm = page.locator('form[action="?/uploadGalleryImages"]');
	await expect(galleryForm.locator('input[name="redirectTo"]')).toHaveValue(
		`/trips/${tripId}?tab=documents#documents`
	);
	const png = Buffer.from(
		'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
		'base64'
	);
	await galleryForm.locator('input[type="file"]').setInputFiles({
		name: 'dot.png',
		mimeType: 'image/png',
		buffer: png
	});
	await expect(page).toHaveURL(/tab=documents#documents/);
	await expect(page.locator('#trip-tab-documents')).toHaveAttribute('aria-current', 'page');

	const linkForm = page.locator('form[action="?/addDocumentLink"]');
	await linkForm.locator('input[name="label"]').fill('E2E map');
	await linkForm.locator('input[name="url"]').fill('https://example.com/map');
	await linkForm.getByRole('button', { name: 'Add link' }).click();
	await expect(page).toHaveURL(/tab=documents#documents/);
	await expect(page.getByRole('link', { name: 'E2E map' })).toBeVisible();
	await expect(page.locator('#trip-tab-documents')).toHaveAttribute('aria-current', 'page');
});

test('trip list keeps filter, status, sort, and a reserved-character tag', async ({ page }) => {
	const stamp = Date.now();
	const name = `Filter Keep ${stamp}`;
	const tag = 'work&play #1';

	await page.goto('/trips/new', { waitUntil: 'networkidle' });
	await page.getByLabel('Trip name').fill(name);
	await page.getByLabel('Start date').fill('2030-06-01');
	await page.getByLabel('End date').fill('2030-06-10');
	await page.getByLabel('Tags').fill(tag);
	await page.click('button:has-text("Create trip")');
	await page.waitForURL(/\/trips\/\d+/, { waitUntil: 'load' });

	await page.goto(`/trips?q=${stamp}&sort=name&order=desc&status=booked`, { waitUntil: 'networkidle' });
	await expect(page.getByRole('heading', { name })).toBeVisible();

	await page.getByRole('button', { name: 'Bulk actions' }).click();
	await page.getByRole('checkbox', { name: `Select ${name}` }).check();
	await page.getByRole('button', { name: 'Archive' }).click();
	await page.waitForURL(/\/trips\/?(?:\?.*)?$/);

	await page.goto(`/trips?q=${stamp}&sort=name&order=desc&status=booked&filter=archived`, {
		waitUntil: 'networkidle'
	});
	await expect(page.getByRole('heading', { name })).toBeVisible();

	await page.getByRole('link', { name: 'Favorites' }).click();
	await expect.poll(() => new URL(page.url()).searchParams.get('filter')).toBe('favorites');
	let params = new URL(page.url()).searchParams;
	expect(params.get('q')).toBe(String(stamp));
	expect(params.get('sort')).toBe('name');
	expect(params.get('order')).toBe('desc');
	expect(params.get('status')).toBe('booked');

	await page.getByRole('link', { name: 'Archived' }).click();
	await expect(page.getByRole('heading', { name })).toBeVisible();
	params = new URL(page.url()).searchParams;
	expect(params.get('filter')).toBe('archived');
	expect(params.get('q')).toBe(String(stamp));
	expect(params.get('sort')).toBe('name');
	expect(params.get('order')).toBe('desc');
	expect(params.get('status')).toBe('booked');
	expect(params.get('tag')).toBeNull();

	const tagLink = page.getByRole('link', { name: tag, exact: true });
	await tagLink.click();
	await expect.poll(() => new URL(page.url()).searchParams.get('tag')).toBe(tag);
	params = new URL(page.url()).searchParams;
	expect(params.get('filter')).toBe('archived');
	expect(params.get('q')).toBe(String(stamp));
	expect(params.get('sort')).toBe('name');
	expect(params.get('order')).toBe('desc');
	expect(params.get('status')).toBe('booked');
	await expect(page.getByRole('link', { name: tag, exact: true })).toHaveAttribute('aria-current', 'true');

	await page.getByRole('link', { name: tag, exact: true }).click();
	await expect.poll(() => new URL(page.url()).searchParams.has('tag')).toBe(false);
	params = new URL(page.url()).searchParams;
	expect(params.get('filter')).toBe('archived');
	expect(params.get('q')).toBe(String(stamp));
	expect(params.get('sort')).toBe('name');
	expect(params.get('order')).toBe('desc');
	expect(params.get('status')).toBe('booked');
	await expect(page.getByRole('heading', { name })).toBeVisible();
});
