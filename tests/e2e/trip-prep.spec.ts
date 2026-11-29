import { test, expect } from './fixtures';
import { createTrip } from './helpers';

test('prep modules persist on the prep tab', async ({ page }) => {
	const { tripId } = await createTrip(page);
	await page.goto(`/trips/${tripId}?tab=prep#prep`, { waitUntil: 'load' });
	await expect(page.getByText('No home tasks yet.')).toBeVisible();
	await expect(page.getByText('No entry requirements yet.')).toBeVisible();
	await expect(page.getByText('No medications yet.')).toBeVisible();
	await expect(page.getByText('No important items yet.')).toBeVisible();

	const home = page.locator('form[action="?/addHomeTask"]');
	await home.getByLabel('Home task').fill('Hold the mail');
	await home.getByLabel('Home task due date').fill('2026-07-01');
	await home.getByRole('button', { name: 'Add task' }).click();
	await expect(page.getByRole('button', { name: 'Hold the mail' })).toBeVisible();
	await expect(page).toHaveURL(/tab=prep/);

	const requirement = page.locator('form[action="?/addEntryRequirement"]');
	await requirement.getByLabel('Country').fill('Japan');
	await requirement.getByLabel('Requirement type').selectOption('visa');
	await requirement.getByLabel('Requirement status').selectOption('needed');
	await requirement.getByRole('button', { name: 'Add requirement' }).click();
	await expect(page.getByText('Japan')).toBeVisible();
	await expect(page).toHaveURL(/tab=prep/);

	const medication = page.locator('form[action="?/addMedication"]');
	await medication.getByLabel('Medication name').fill('Claritin');
	await medication.getByLabel('Dosage').fill('5mg');
	await medication.getByRole('button', { name: 'Add medication' }).click();
	await expect(page.getByText('Claritin')).toBeVisible();
	await expect(page.getByText('5mg')).toBeVisible();
	await expect(page).toHaveURL(/tab=prep/);

	const item = page.locator('form[action="?/addImportantItem"]');
	await item.getByLabel('Important item name').fill('Passport');
	await item.getByLabel('Serial number').fill('ABC123');
	await item.getByRole('button', { name: 'Add important item' }).click();
	await expect(page.getByText('Passport')).toBeVisible();
	await expect(page.getByText('Serial: ABC123')).toBeVisible();
	await expect(page).toHaveURL(/tab=prep/);

	await page.reload({ waitUntil: 'load' });
	await expect(page).toHaveURL(/tab=prep/);
	await expect(page.getByRole('button', { name: 'Hold the mail' })).toBeVisible();
	await expect(page.getByText('Japan')).toBeVisible();
	await expect(page.getByText('Claritin')).toBeVisible();
	await expect(page.getByText('Serial: ABC123')).toBeVisible();
});
