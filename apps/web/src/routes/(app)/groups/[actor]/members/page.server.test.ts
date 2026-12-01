import { beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:workers';
import { SpaceAccessDenied } from '#lib/spaces/server/space-credential.js';

const mocks = vi.hoisted(() => ({
	groupView: vi.fn(),
	requireGroupWriter: vi.fn(),
	callerSession: vi.fn(),
	readRoster: vi.fn(),
	listJoinRequests: vi.fn()
}));
vi.mock('#lib/groups/server/context.js', async (importActual) => ({
	...(await importActual<typeof import('#lib/groups/server/context.js')>()),
	groupView: mocks.groupView,
	requireGroupWriter: mocks.requireGroupWriter
}));
vi.mock('#lib/private-events/server/caller.js', () => ({ callerSession: mocks.callerSession }));
vi.mock('#lib/groups/server/roster.js', () => ({
	readRoster: mocks.readRoster,
	listJoinRequests: mocks.listJoinRequests
}));

import { load } from './+page.server';

const GROUP = 'did:plc:group';
const ALICE = 'did:plc:alice';
const BOB = 'did:plc:bob';
const CAROL = 'did:plc:carol';
const ORIGIN = 'https://host.example';
const person = { did: ALICE, scope: 'atproto', handle: vi.fn() };
const writer = { did: GROUP, handle: vi.fn() };

const request = (query = '') =>
	({
		params: { actor: GROUP },
		locals: { did: ALICE, session: {} },
		url: new URL(`https://atmo.example/groups/${GROUP}/members${query}`),
		setHeaders: vi.fn()
	}) as unknown as Parameters<typeof load>[0];

const NONE = { admit: false, assign: false, remove: false };
const ALL = { admit: true, assign: true, remove: true };
const view = (over: Record<string, unknown> = {}) => ({
	did: GROUP,
	name: 'Dale supper club',
	hostSite: { url: `${ORIGIN}/`, name: 'host.example' },
	hostOrigin: ORIGIN,
	canAct: true,
	personal: { profile: null, public: true, joinPolicy: 'approval' },
	member: true,
	confirmed: true,
	linked: null,
	hasLink: false,
	unreachable: false,
	hidden: false,
	askAccess: false,
	...over
});
const linked = (can: Partial<typeof ALL & { makeRole: boolean; calendarPolicy: boolean }>) => ({
	meta: { profile: null, public: true },
	listed: true,
	can: { post: true, membersOnly: false, turnOnMembersOnly: false, ...can }
});

const entry = (did: string, roles: string[], confirmed: boolean | null) => ({
	did,
	handle: null,
	roles,
	createdAt: 'x',
	confirmed
});
/** The group's roles as a new group at the host has them, and one that only posts. */
const ROLE_RECORDS = [
	{ rkey: 'admin', value: { permissions: ['include:org.atgrp.authManageAdmin'] } },
	{ rkey: 'member', value: {} },
	{ rkey: 'event-poster', value: { permissions: ['repo:community.lexicon.calendar.event'] } }
];
const roster = (yours: string[]) => ({
	entries: [entry(ALICE, ['member', 'admin'], true), entry(BOB, ['member'], false)],
	next: null,
	roles: [{ id: 'admin', name: 'admin' }],
	roleRecords: ROLE_RECORDS,
	yours
});
const REQUESTS = [{ did: CAROL, handle: null, message: 'I make a good crumble.', createdAt: 'x' }];

beforeEach(() => {
	vi.resetAllMocks();
	Object.assign(env, { GROUP_HOST_URL: ORIGIN });
	mocks.callerSession.mockResolvedValue(person);
	mocks.groupView.mockResolvedValue(view());
	mocks.requireGroupWriter.mockResolvedValue(writer);
	mocks.readRoster.mockResolvedValue(roster(['member', 'admin']));
	mocks.listJoinRequests.mockResolvedValue({ requests: REQUESTS, more: false });
});

describe("a group's members page", () => {
	it('offers in the Roles menu Event poster before the group has it only to a link that may make it and let it post members-only events', async () => {
		const offered = async (can: Parameters<typeof linked>[0]) => {
			mocks.groupView.mockResolvedValue(view({ linked: linked(can) }));
			const page = await load(request());
			return page.state === 'roster' ? page.assignable.map((role) => role.id) : null;
		};
		expect(await offered({ ...ALL, makeRole: true, calendarPolicy: true })).toEqual([
			'admin',
			'event-poster'
		]);
		expect(await offered({ ...ALL, makeRole: true })).toEqual(['admin']);
		// Nothing to give without changing roles.
		expect(await offered({ ...NONE, makeRole: true, calendarPolicy: true })).toEqual([]);
	});
	it('shows a member who only posts the confirmed members, read at the group’s checked host, and nothing to manage', async () => {
		mocks.groupView.mockResolvedValue(view({ linked: linked(NONE) }));
		mocks.readRoster.mockResolvedValue(roster(['member', 'event-poster']));
		const page = await load(request());
		expect(mocks.readRoster).toHaveBeenCalledWith(
			person,
			{ did: GROUP, origin: ORIGIN },
			true,
			null
		);
		expect(page).toMatchObject({
			state: 'roster',
			listed: [entry(ALICE, ['member', 'admin'], true)],
			unconfirmed: [],
			manage: NONE,
			requests: null,
			approve: null
		});
		expect(mocks.listJoinRequests).not.toHaveBeenCalled();
	});

	it('gives an admin whose link may manage the requests, the controls, and those not confirmed yet', async () => {
		mocks.groupView.mockResolvedValue(view({ linked: linked(ALL) }));
		const page = await load(request());
		expect(mocks.listJoinRequests).toHaveBeenCalledWith(writer);
		expect(page).toMatchObject({
			manage: ALL,
			requests: REQUESTS,
			unconfirmed: [entry(BOB, ['member'], false)],
			approve: null
		});
	});

	it('offers only the controls the granted scope reaches: a link that may only remove lists no requests', async () => {
		mocks.groupView.mockResolvedValue(view({ linked: linked({ ...NONE, remove: true }) }));
		const page = await load(request());
		expect(page).toMatchObject({ manage: { ...NONE, remove: true }, requests: null });
		expect(mocks.listJoinRequests).not.toHaveBeenCalled();
	});

	it('asks an admin to approve again when their link was approved before atmo could manage members', async () => {
		mocks.groupView.mockResolvedValue(view({ linked: linked(NONE) }));
		expect(await load(request())).toMatchObject({ manage: NONE, approve: 'again' });
	});

	it('asks an admin who never approved atmo to approve at the group host, and nobody whose roles can’t manage', async () => {
		expect(await load(request())).toMatchObject({ approve: 'first' });
		mocks.readRoster.mockResolvedValue(roster(['member']));
		expect(await load(request())).toMatchObject({ approve: null });
		// Nor while the group host can't be reached.
		mocks.readRoster.mockResolvedValue(roster(['member', 'admin']));
		mocks.groupView.mockResolvedValue(view({ canAct: false }));
		expect(await load(request())).toMatchObject({ approve: null });
	});

	it('still lists the members when the requests could not be read', async () => {
		vi.spyOn(console, 'warn').mockImplementation(() => {});
		mocks.groupView.mockResolvedValue(view({ linked: linked(ALL) }));
		mocks.listJoinRequests.mockRejectedValue(new Error('down'));
		expect(await load(request())).toMatchObject({ state: 'roster', requests: null });
	});

	it('shows nobody to someone who is not a member, or whom the host does not let read it', async () => {
		mocks.groupView.mockResolvedValue(view({ member: false }));
		expect(await load(request())).toMatchObject({ state: 'hidden' });
		expect(mocks.readRoster).not.toHaveBeenCalled();

		mocks.groupView.mockResolvedValue(view());
		mocks.readRoster.mockRejectedValue(
			new SpaceAccessDenied(`at:space/${GROUP}/org.atgrp.members/self`, '400 NotAuthorized')
		);
		expect(await load(request())).toMatchObject({ state: 'hidden' });
	});
});
