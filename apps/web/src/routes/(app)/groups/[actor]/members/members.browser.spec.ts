import { afterEach, describe, expect, it, vi } from 'vitest';
import { page, userEvent, type Locator } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';
import { error } from '@sveltejs/kit';
import '../../../../../app.css';

const mocks = vi.hoisted(() => ({
	approveRequest: vi.fn(),
	denyRequest: vi.fn(),
	changeRole: vi.fn(),
	removeFromGroup: vi.fn()
}));
// The acts are SvelteKit remote commands, which a browser test has no server for.
vi.mock('#lib/groups/members.remote.js', () => mocks);
vi.mock('@svelte-atproto/oauth/client', () => ({ requestPermissions: vi.fn() }));

import MembersPage from './+page.svelte';

const GROUP = 'did:plc:group';
const ALICE = 'did:plc:alice';
const BOB = 'did:plc:bob';
const CAROL = 'did:plc:carol';
const DANA = 'did:plc:dana';

const entry = (did: string, handle: string | null, roles: string[], confirmed = true) => ({
	did,
	handle,
	roles,
	createdAt: 'x',
	confirmed
});

const NONE = { admit: false, assign: false, remove: false };
const ALL = { admit: true, assign: true, remove: true };
const rosterPage = (manage = ALL, over = {}) => ({
	pageTitle: 'Members - Dale supper club',
	group: {
		did: GROUP,
		name: 'Dale supper club',
		hostSite: { url: 'https://host.example/', name: 'host.example' }
	},
	you: ALICE,
	state: 'roster',
	listed: [
		entry(ALICE, 'alice.example', ['member', 'admin']),
		entry(BOB, 'bob.example', ['member', 'event-poster'])
	],
	unconfirmed: manage.admit ? [entry(DANA, null, ['member'], false)] : [],
	roles: [
		{ id: 'admin', name: 'admin' },
		{ id: 'member', name: 'member' },
		{ id: 'event-poster', name: 'Event poster' }
	],
	assignable: manage.assign
		? [
				{ id: 'admin', name: 'admin' },
				{ id: 'event-poster', name: 'Event poster' }
			]
		: [],
	yours: ['member', 'admin'],
	manage,
	next: null,
	paged: false,
	requests: manage.admit
		? [{ did: CAROL, handle: 'carol.example', message: 'I make a good crumble.', createdAt: 'x' }]
		: null,
	moreRequests: false,
	approve: null,
	...over
});

/** What a locator's element says, or nothing while it is not there. */
const text = (locator: Locator) => locator.query()?.textContent ?? '';

afterEach(() => vi.resetAllMocks());

describe("a group's members page", () => {
	it('lists the members with their roles, and gives a member whose link manages nothing no controls', async () => {
		render(MembersPage, { data: rosterPage(NONE, { yours: ['member'] }) as never });
		const members = page.getByRole('list', { name: 'Members' });
		await expect.poll(() => text(members)).toMatch(/@alice\.example/);
		await expect.poll(() => text(members)).toMatch(/Event poster/);
		expect(page.getByRole('button').elements()).toHaveLength(0);
		expect(page.getByRole('list', { name: 'Asking to join' }).elements()).toHaveLength(0);
		expect(page.getByRole('list', { name: 'Not confirmed yet' }).elements()).toHaveLength(0);
	});

	it('shows an admin the requests with their message, and approves or denies each', async () => {
		mocks.approveRequest.mockResolvedValue({ ok: true });
		mocks.denyRequest.mockResolvedValue({ ok: true });
		render(MembersPage, { data: rosterPage() as never });
		const requests = page.getByRole('list', { name: 'Asking to join' });
		await expect.poll(() => text(requests)).toMatch(/I make a good crumble\./);
		await requests.getByRole('button', { name: 'Approve' }).click();
		await expect
			.poll(() => mocks.approveRequest)
			.toHaveBeenCalledWith({ groupDid: GROUP, did: CAROL });
		await requests.getByRole('button', { name: 'Deny' }).click();
		await expect
			.poll(() => mocks.denyRequest)
			.toHaveBeenCalledWith({ groupDid: GROUP, did: CAROL });
	});

	it('gives and takes roles from the Roles menu, keeping member, and removes, never for themselves', async () => {
		mocks.changeRole.mockResolvedValue({ ok: true });
		mocks.removeFromGroup.mockResolvedValue({ ok: true });
		render(MembersPage, {
			data: rosterPage(ALL, {
				listed: [
					entry(ALICE, 'alice.example', ['member', 'admin']),
					entry(BOB, 'bob.example', ['member']),
					entry(CAROL, 'carol.example', ['member', 'admin'])
				]
			}) as never
		});
		const members = page.getByRole('list', { name: 'Members' });
		// Bob's and Carol's, not Alice's own.
		expect(members.getByRole('button', { name: 'Roles' }).elements()).toHaveLength(2);
		await members.getByRole('button', { name: 'Roles' }).first().click();
		const bobs = page.getByRole('dialog', { name: 'Roles for @bob.example' });
		await expect.element(bobs.getByRole('checkbox', { name: 'Member (everyone)' })).toBeDisabled();
		await expect.element(bobs.getByRole('checkbox', { name: 'Member (everyone)' })).toBeChecked();
		await bobs.getByRole('checkbox', { name: 'Event poster' }).click();
		await expect
			.poll(() => mocks.changeRole)
			.toHaveBeenCalledWith({ groupDid: GROUP, did: BOB, role: 'event-poster', holds: true });
		await userEvent.keyboard('{Escape}');
		await members.getByRole('button', { name: 'Roles' }).last().click();
		const carols = page.getByRole('dialog', { name: 'Roles for @carol.example' });
		await expect.element(carols.getByRole('checkbox', { name: 'admin' })).toBeChecked();
		await carols.getByRole('checkbox', { name: 'admin' }).click();
		await expect
			.poll(() => mocks.changeRole)
			.toHaveBeenLastCalledWith({ groupDid: GROUP, did: CAROL, role: 'admin', holds: false });
		await userEvent.keyboard('{Escape}');
		expect(members.getByRole('button', { name: 'Remove' }).elements()).toHaveLength(2);
		await members.getByRole('button', { name: 'Remove' }).first().click();
		await expect
			.poll(() => mocks.removeFromGroup)
			.toHaveBeenCalledWith({ groupDid: GROUP, did: BOB });
	});

	it('shows the reason the server gives for a refusal', async () => {
		mocks.removeFromGroup.mockImplementation(async () =>
			error(409, 'That would leave the group with no admin. Make someone else an admin first.')
		);
		render(MembersPage, { data: rosterPage() as never });
		await page
			.getByRole('list', { name: 'Members' })
			.getByRole('button', { name: 'Remove' })
			.click();
		await expect
			.poll(() => text(page.getByRole('alert')))
			.toContain('That would leave the group with no admin.');
	});

	it('offers to approve again, or to approve at the group host, coming back to this page', async () => {
		for (const [approve, name] of [
			['again', 'Approve again'],
			['first', 'Approve at host.example']
		]) {
			render(MembersPage, { data: rosterPage(NONE, { approve }) as never });
			const button = page.getByRole('button', { name });
			await expect.element(button).toBeVisible();
			const form = (button.element() as HTMLButtonElement).form!;
			expect(form.getAttribute('action')).toBe('/oauth/group/link');
			expect(form.method).toBe('post');
			const sent = new FormData(form);
			expect([sent.get('group'), sent.get('then')]).toEqual([GROUP, 'members']);
		}
	});

	it('links to the next page of members, and back to the first from a later one', async () => {
		render(MembersPage, {
			data: rosterPage(ALL, { next: 'at:space/g/next', paged: true }) as never
		});
		const more = page.getByRole('link', { name: /^More members/ });
		await expect.element(more).toBeVisible();
		const href = new URL(more.element().getAttribute('href') ?? '', 'https://atmo.example');
		expect(decodeURIComponent(href.pathname)).toBe(`/groups/${GROUP}/members`);
		expect(href.searchParams.get('cursor')).toBe('at:space/g/next');
	});
});
