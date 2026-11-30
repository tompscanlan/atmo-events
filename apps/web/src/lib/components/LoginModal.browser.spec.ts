import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';
import { RECENT_ACCOUNTS_STORAGE_KEY } from '@atmo-dev/kit';
import { CONNECTION_SCOPE } from '../meet/connection';
import { JOIN_SCOPES } from '../groups/scopes';
import { keepJoinIntent, readJoinIntent } from '../groups/join-intent';
import { page as appPage } from '../meet/test-app';
import '../../app.css';

const mocks = vi.hoisted(() => ({ login: vi.fn(), signup: vi.fn() }));
vi.mock('../atproto/auth.svelte.js', () => ({ login: mocks.login, signup: mocks.signup }));
vi.mock('@atmo-dev/kit', async (importOriginal) => ({
	...(await importOriginal<typeof import('@atmo-dev/kit')>()),
	createActorSearch: () => async () => []
}));
import LoginModal, { atProtoLoginModalState } from './LoginModal.svelte';

beforeEach(() => {
	vi.clearAllMocks();
	localStorage.removeItem(RECENT_ACCOUNTS_STORAGE_KEY);
	atProtoLoginModalState.hide();
});
afterEach(() => {
	atProtoLoginModalState.hide();
});

async function permissionsAt(path: string, context?: { groups: boolean }) {
	appPage.url = new URL(path, 'https://atmo.rsvp');
	await render(LoginModal);
	atProtoLoginModalState.show(context);
	await page.getByRole('combobox', { name: 'Your handle' }).fill('alice.test');
	await page.getByRole('button', { name: 'Log in', exact: true }).click();
	await expect.element(page.getByRole('dialog', { name: 'Requested permissions' })).toBeVisible();
}

describe('contextual Meet login', () => {
	it('requests meetings during the first sign-in from a scanned link', async () => {
		await permissionsAt('/tools/meet?actor=bob.test');
		await expect.element(page.getByText('Meetings (required)', { exact: true })).toBeVisible();
		await page.getByRole('button', { name: 'Continue to log in', exact: true }).click();
		expect(mocks.login).toHaveBeenCalledExactlyOnceWith(
			'alice.test',
			expect.objectContaining({
				meetings: true,
				scopes: expect.arrayContaining([CONNECTION_SCOPE])
			})
		);
		expect(appPage.url.pathname + appPage.url.search).toBe('/tools/meet?actor=bob.test');
	});
	it('keeps meeting permission out of ordinary sign-in', async () => {
		await permissionsAt('/events');
		await expect
			.element(page.getByText('Meetings (required)', { exact: true }))
			.not.toBeInTheDocument();
		await page.getByRole('button', { name: 'Continue to log in', exact: true }).click();
		expect(mocks.login).toHaveBeenCalledExactlyOnceWith(
			'alice.test',
			expect.objectContaining({ meetings: false })
		);
		expect(mocks.login.mock.calls[0]![1].scopes).not.toContain(CONNECTION_SCOPE);
		await expect
			.element(page.getByText('Groups (required)', { exact: true }))
			.not.toBeInTheDocument();
		expect(mocks.login.mock.calls[0]![1]).not.toHaveProperty('groups');
	});
	it('also includes meeting permission when signing up from a scanned link', async () => {
		appPage.url = new URL('https://atmo.rsvp/tools/meet?did=did:plc:bbbbbbbbbbbbbbbbbbbbbbbb');
		await render(LoginModal);
		atProtoLoginModalState.show();
		await page.getByRole('button', { name: 'Sign up', exact: true }).click();
		await page.getByRole('button', { name: 'Continue to sign up', exact: true }).click();
		expect(mocks.signup).toHaveBeenCalledExactlyOnceWith({ meetings: true });
	});
});

describe("a group's Sign in to join", () => {
	it('asks for the group permissions in that same sign-in', async () => {
		await permissionsAt('/groups/did:plc:group', { groups: true });
		await expect.element(page.getByText('Groups (required)', { exact: true })).toBeVisible();
		await page.getByRole('button', { name: 'Continue to log in', exact: true }).click();
		expect(mocks.login).toHaveBeenCalledExactlyOnceWith(
			'alice.test',
			expect.objectContaining({ groups: true, scopes: expect.arrayContaining([...JOIN_SCOPES]) })
		);
	});
	it('passes on the account picked, so its return is marked for that account alone', async () => {
		const alice = {
			did: 'did:plc:alice',
			handle: 'alice.test',
			lastUsedAt: new Date().toISOString()
		};
		localStorage.setItem(RECENT_ACCOUNTS_STORAGE_KEY, JSON.stringify([alice]));
		appPage.url = new URL('/groups/did:plc:group', 'https://atmo.rsvp');
		await render(LoginModal);
		atProtoLoginModalState.show({ groups: true });
		await page.getByRole('button', { name: '@alice.test', exact: true }).click();
		await page.getByRole('button', { name: 'Continue to log in', exact: true }).click();
		expect(mocks.login).toHaveBeenCalledExactlyOnceWith(
			'alice.test',
			expect.objectContaining({ groups: true, did: 'did:plc:alice' })
		);
	});
	it('asks for them in that sign-in alone, not the next one', async () => {
		appPage.url = new URL('/groups/did:plc:group', 'https://atmo.rsvp');
		await render(LoginModal);
		atProtoLoginModalState.show({ groups: true });
		atProtoLoginModalState.hide();
		atProtoLoginModalState.show();
		await page.getByRole('combobox', { name: 'Your handle' }).fill('alice.test');
		await page.getByRole('button', { name: 'Log in', exact: true }).click();
		await expect.element(page.getByRole('dialog', { name: 'Requested permissions' })).toBeVisible();
		await expect
			.element(page.getByText('Groups (required)', { exact: true }))
			.not.toBeInTheDocument();
	});
});

describe("a group's Join pressed logged out", () => {
	it('is kept while the log-in it opened is open, and forgotten once that log-in is closed', async () => {
		const group = 'did:plc:group';
		appPage.url = new URL(`/groups/${group}`, 'https://atmo.rsvp');
		await render(LoginModal);
		keepJoinIntent({ group, did: null, policy: null, message: '' });
		atProtoLoginModalState.show({ groups: true });
		await expect.element(page.getByRole('dialog')).toBeVisible();
		expect(readJoinIntent(group)).not.toBeNull();
		atProtoLoginModalState.hide();
		await expect.poll(() => readJoinIntent(group)).toBeNull();
	});
	async function logInFromJoin(group: string) {
		appPage.url = new URL(`/groups/${group}`, 'https://atmo.rsvp');
		await render(LoginModal);
		keepJoinIntent({ group, did: null, policy: null, message: '' });
		atProtoLoginModalState.show({ groups: true });
		await page.getByRole('combobox', { name: 'Your handle' }).fill('alice.test');
		await page.getByRole('button', { name: 'Log in', exact: true }).click();
		await page.getByRole('button', { name: 'Continue to log in', exact: true }).click();
	}
	it('is forgotten when the log-in it opened fails, though the dialog stays open', async () => {
		const group = 'did:plc:group';
		mocks.login.mockRejectedValueOnce(new Error('no such handle'));
		await logInFromJoin(group);
		await expect.poll(() => readJoinIntent(group)).toBeNull();
		await expect.element(page.getByRole('dialog')).toBeVisible();
	});
	it('is kept when the log-in it opened goes through, for the return', async () => {
		const group = 'did:plc:group';
		mocks.login.mockResolvedValueOnce(undefined);
		// Once logged in, closing the dialog is no reason to drop the press.
		Object.assign(appPage, { data: { did: 'did:plc:alice' } });
		await logInFromJoin(group);
		await expect.poll(() => mocks.login.mock.calls.length).toBe(1);
		expect(readJoinIntent(group)).not.toBeNull();
		Reflect.deleteProperty(appPage, 'data');
	});
});
