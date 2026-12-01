import { afterEach, describe, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';
import { error } from '@sveltejs/kit';
import '../../../../../app.css';

const mocks = vi.hoisted(() => ({ saveGroupSettings: vi.fn() }));
// The save is a SvelteKit remote command, which a browser test has no server for.
vi.mock('#lib/groups/group.remote.js', () => mocks);

import SettingsPage from './+page.svelte';

const GROUP = 'did:plc:group';
const SETTINGS = {
	name: 'Night Riders',
	description: 'We ride at night.',
	website: 'https://riders.example/',
	joinPolicy: 'approval',
	public: true,
	picture: false
};

const settingsPage = () => ({
	pageTitle: 'Settings - Night Riders',
	group: { did: GROUP, name: 'Night Riders', avatar: null },
	settings: SETTINGS
});

afterEach(() => vi.resetAllMocks());

describe("a group's settings page", () => {
	it('starts from the settings as they are, and saves what the form says', async () => {
		mocks.saveGroupSettings.mockResolvedValue({ ok: true });
		render(SettingsPage, { data: settingsPage() as never });
		await expect.element(page.getByLabelText('Name')).toHaveValue('Night Riders');
		await expect.element(page.getByLabelText('Website')).toHaveValue('https://riders.example/');
		await page.getByLabelText('Name').fill('Night Owls');
		await page.getByLabelText('Only its members').click();
		await page.getByRole('button', { name: 'Save' }).click();
		await expect.poll(() => mocks.saveGroupSettings).toHaveBeenCalled();
		expect(mocks.saveGroupSettings).toHaveBeenCalledWith({
			groupDid: GROUP,
			shownPublic: true,
			settings: {
				name: 'Night Owls',
				description: 'We ride at night.',
				website: 'https://riders.example/',
				joinPolicy: 'approval',
				public: false
			}
		});
		// No picture picked: the group's is kept as it is.
		expect(mocks.saveGroupSettings.mock.calls[0][0]).not.toHaveProperty('picture');
	});

	it('keeps a join policy atmo does not know, unless another is picked', async () => {
		mocks.saveGroupSettings.mockResolvedValue({ ok: true });
		render(SettingsPage, {
			data: { ...settingsPage(), settings: { ...SETTINGS, joinPolicy: null } } as never
		});
		await expect.element(page.getByLabelText('How people join')).toHaveValue('');
		expect(
			page.getByRole('option', { name: 'As it is now, set outside atmo' }).elements()
		).toHaveLength(1);
		await page.getByRole('button', { name: 'Save' }).click();
		await expect.poll(() => mocks.saveGroupSettings).toHaveBeenCalled();
		expect(mocks.saveGroupSettings.mock.calls[0][0].settings.joinPolicy).toBe('');
	});

	it('offers no such choice for a join policy atmo knows', async () => {
		render(SettingsPage, { data: settingsPage() as never });
		await expect.element(page.getByLabelText('How people join')).toHaveValue('approval');
		expect(
			page.getByRole('option', { name: 'As it is now, set outside atmo' }).elements()
		).toHaveLength(0);
	});

	it('takes a name as long as the server does, counted as the server counts it', async () => {
		render(SettingsPage, { data: settingsPage() as never });
		const name = page.getByLabelText('Name');
		const input = () => name.element() as HTMLInputElement;
		// 64 characters, one of them an emoji of several code units.
		await name.fill(`${'x'.repeat(63)}👩‍👩‍👧`);
		expect(input().checkValidity()).toBe(true);
		await name.fill('x'.repeat(65));
		expect(input().checkValidity()).toBe(false);
		expect(input().validationMessage).toBe('Up to 64 characters.');
		await page.getByRole('button', { name: 'Save' }).click();
		expect(mocks.saveGroupSettings).not.toHaveBeenCalled();
	});

	it('shows the reason the server gives for a refusal', async () => {
		mocks.saveGroupSettings.mockImplementation(async () =>
			error(403, 'Your role in this group no longer allows that.')
		);
		render(SettingsPage, { data: settingsPage() as never });
		await page.getByRole('button', { name: 'Save' }).click();
		await expect
			.element(page.getByRole('alert'))
			.toHaveTextContent('Your role in this group no longer allows that.');
	});

	it('sends a picked picture with the save, its bytes and type', async () => {
		mocks.saveGroupSettings.mockResolvedValue({ ok: true });
		render(SettingsPage, { data: settingsPage() as never });
		const bytes = [137, 80, 78, 71, 13, 10, 26, 10];
		await userEvent.upload(
			page.getByLabelText('Picture'),
			new File([new Uint8Array(bytes)], 'riders.png', { type: 'image/png' })
		);
		await page.getByRole('button', { name: 'Save' }).click();
		await expect.poll(() => mocks.saveGroupSettings).toHaveBeenCalled();
		expect(mocks.saveGroupSettings.mock.calls[0][0].picture).toEqual({
			bytes,
			mimeType: 'image/png'
		});
	});

	it('takes no picture of a type the group host refuses, and keeps the one there', async () => {
		mocks.saveGroupSettings.mockResolvedValue({ ok: true });
		render(SettingsPage, { data: settingsPage() as never });
		await userEvent.upload(
			page.getByLabelText('Picture'),
			new File(['GIF89a'], 'riders.gif', { type: 'image/gif' })
		);
		await expect
			.element(page.getByRole('alert'))
			.toHaveTextContent('Pick a PNG, JPEG or WebP image.');
		await page.getByRole('button', { name: 'Save' }).click();
		await expect.poll(() => mocks.saveGroupSettings).toHaveBeenCalled();
		expect(mocks.saveGroupSettings.mock.calls[0][0]).not.toHaveProperty('picture');
	});

	it('offers no Remove to a group with no picture', async () => {
		render(SettingsPage, { data: settingsPage() as never });
		await expect.element(page.getByRole('button', { name: 'Change picture' })).toBeVisible();
		expect(page.getByRole('button', { name: 'Remove' }).elements()).toHaveLength(0);
	});

	it("removes the group's picture with the save", async () => {
		mocks.saveGroupSettings.mockResolvedValue({ ok: true });
		render(SettingsPage, {
			data: { ...settingsPage(), settings: { ...SETTINGS, picture: true } } as never
		});
		await page.getByRole('button', { name: 'Remove' }).click();
		await page.getByRole('button', { name: 'Save' }).click();
		await expect.poll(() => mocks.saveGroupSettings).toHaveBeenCalled();
		expect(mocks.saveGroupSettings.mock.calls[0][0].picture).toBeNull();
	});
});
