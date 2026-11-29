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
