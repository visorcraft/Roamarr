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
