import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
	SpaceAccessDenied,
	type SpaceCall,
	type SpaceHosts
} from '#lib/spaces/server/space-credential.js';
import type { XrpcHandle } from './xrpc';

const mocks = vi.hoisted(() => ({
	exchangeSpaceCredential: vi.fn(),
	fetchWithCredential: vi.fn(),
	spaceIdentity: vi.fn()
}));
vi.mock('#lib/spaces/server/space-credential.js', async (importActual) => ({
	...(await importActual<typeof import('#lib/spaces/server/space-credential.js')>()),
	exchangeSpaceCredential: mocks.exchangeSpaceCredential,
	fetchWithCredential: mocks.fetchWithCredential,
	spaceIdentity: mocks.spaceIdentity
}));

import {
	admitMember,
	denyJoinRequest,
	listJoinRequests,
	readRoster,
	removeMember,
	RosterRefused,
	setMemberRole
} from './roster';
import { XrpcError } from './xrpc';

const GROUP = 'did:plc:group';
const ALICE = 'did:plc:alice';
const BOB = 'did:plc:bob';
const CAROL = 'did:web:carol.example%3A8443';
const MEMBERS = `at:space/${GROUP}/org.atgrp.members/self`;
/** The group's host, as checked for the page or as the link was approved at; members' own PDSes. */
const HOSTS: SpaceHosts = {
	repoHost: async (did) => (did === GROUP ? 'https://host.example' : `https://pds.${did}`),
	kemKey: async () => 'did:key:z'
};
const PINNED = { did: GROUP, origin: 'https://host.example' };
const caller = { did: ALICE, scope: 'atproto', handle: vi.fn() };

/** The members space as the credential reads it: pages of records by collection, a membership
 *  read on its own, and the confirmations in members' own repos. */
function space(
	pages: Record<string, unknown[][]>,
	confirmed: Record<string, 'yes' | 'no' | 'down'> = {}
) {
	mocks.fetchWithCredential.mockImplementation(
		async (_cred: unknown, _hosts: unknown, call: SpaceCall) => {
			if (call.nsid === 'com.atproto.space.listRecords') {
				const all = pages[call.query.collection] ?? [[]];
				const at = Number(call.query.cursor ?? 0);
				// The group host's `cursor: null` on the last page.
				const cursor = at + 1 < all.length ? String(at + 1) : null;
				return Response.json({ records: all[at], cursor });
			}
			if (call.query.collection === 'org.atgrp.membership') {
				const found = (pages['org.atgrp.membership'] ?? [])
					.flat()
					.find((record) => (record as { rkey: string }).rkey === call.query.rkey);
				if (!found) return Response.json({ error: 'RecordNotFound' }, { status: 400 });
				return Response.json({ uri: 'u', cid: 'c', value: (found as { value: unknown }).value });
			}
			const state = confirmed[call.query.repo] ?? 'no';
			if (state === 'yes') return Response.json({ uri: 'u', cid: 'c', value: { createdAt: 'x' } });
			if (state === 'down') return new Response(null, { status: 502 });
			return Response.json({ error: 'RecordNotFound' }, { status: 400 });
		}
	);
}

const membership = (rkey: string, roles: string[], createdAt: string) => ({
	collection: 'org.atgrp.membership',
	rkey,
	cid: 'c',
	value: { $type: 'org.atgrp.membership', roles, createdAt }
});
const role = (rkey: string, value: Record<string, unknown> = {}) => ({
	collection: 'org.atgrp.role',
	rkey,
	cid: 'c',
	value: { $type: 'org.atgrp.role', ...value }
});

beforeEach(() => {
	vi.resetAllMocks();
	mocks.exchangeSpaceCredential.mockResolvedValue({ token: 't', signer: {} });
	mocks.spaceIdentity.mockImplementation(async (did: string) => ({
		pds: 'https://pds.example',
		handle: did === BOB ? 'handle.invalid' : `${did.split(':').at(-1)}.example`
	}));
});

describe('the roster, read with the person’s own access', () => {
	it('lists one page of memberships, with roles, handles and confirmations, oldest first', async () => {
		space(
			{
				'org.atgrp.membership': [
					[
						membership('did:web:carol.example:8443', ['member', 'rider'], '2026-11-03T00:00:00Z'),
						membership(BOB, ['member'], '2026-11-01T00:00:00Z')
					],
					[membership(ALICE, ['member', 'admin'], '2026-11-02T00:00:00Z')]
				],
				'org.atgrp.role': [[role('member'), role('rider'), role('admin', { displayName: 'Admin' })]]
			},
			{ [BOB]: 'yes', [CAROL]: 'down' }
		);
		const roster = await readRoster(caller, PINNED, true, null, HOSTS);
		expect(roster.entries).toEqual([
			{
				did: BOB,
				handle: null,
				roles: ['member'],
				createdAt: '2026-11-01T00:00:00Z',
				confirmed: true
			},
			{
				// The record key's port written plain, the DID's encoded.
				did: CAROL,
				handle: 'carol.example%3A8443.example',
				roles: ['member', 'rider'],
				createdAt: '2026-11-03T00:00:00Z',
				// A confirmation that could not be read counts as not there.
				confirmed: false
			}
		]);
		expect(roster.next).toBe('1');
		// Admin, then member, then the rest by ID.
		expect(roster.roles.map((r) => r.name)).toEqual(['Admin', 'member', 'rider']);
		// Their own, from their membership on another page.
		expect(roster.yours).toEqual(['member', 'admin']);
		// One credential for the members space, bought with the person's own session, at the
		// group's host; each confirmation read at the member's own PDS.
		expect(mocks.exchangeSpaceCredential).toHaveBeenCalledTimes(1);
		expect(mocks.exchangeSpaceCredential).toHaveBeenCalledWith(
			caller,
			MEMBERS,
			'https://host.example'
		);
		expect(mocks.fetchWithCredential).toHaveBeenCalledWith(
			expect.anything(),
			HOSTS,
			expect.objectContaining({ host: 'https://pds.did:plc:bob', audience: BOB })
		);
	});

	it('leaves out records of another collection, and memberships with no roles', async () => {
		space(
			{
				'org.atgrp.membership': [
					[
						membership(ALICE, ['member'], 'x'),
						// Shaped as a membership, so only its collection gives it away.
						{ ...membership(BOB, ['member'], 'x'), collection: 'org.atgrp.role' },
						{ collection: 'org.atgrp.membership', rkey: CAROL, value: { createdAt: 'x' } }
					]
				]
			},
			{ [ALICE]: 'yes' }
		);
		const roster = await readRoster(caller, PINNED, true, null, HOSTS);
		expect(roster.entries.map((e) => e.did)).toEqual([ALICE]);
	});

	it('throws when the host does not let them read it, or a list fails', async () => {
		const denied = new SpaceAccessDenied(MEMBERS, '400 NotAuthorized');
		mocks.exchangeSpaceCredential.mockRejectedValue(denied);
		await expect(readRoster(caller, PINNED, true, null, HOSTS)).rejects.toBe(denied);

		mocks.exchangeSpaceCredential.mockResolvedValue({ token: 't', signer: {} });
		mocks.fetchWithCredential.mockResolvedValue(new Response(null, { status: 500 }));
		await expect(readRoster(caller, PINNED, true, null, HOSTS)).rejects.toBeInstanceOf(XrpcError);
	});
});

/** The group's session at the host it was approved at, answering each call with `answer`. */
function writer(answer: (path: string, init: RequestInit) => Response = () => Response.json({})) {
	const handle = vi.fn<XrpcHandle>(async (path, init) => answer(path, init));
	return { did: GROUP, handle, spaces: HOSTS };
}
const body = (handle: ReturnType<typeof writer>['handle'], call = 0) =>
	JSON.parse(String(handle.mock.calls[call][1].body));
const refusal =
	(error: string, status = 400) =>
	() =>
		Response.json({ error }, { status });

describe('the join requests, as the group', () => {
	it('reads every page, taking the host’s null cursor as the end', async () => {
		const g = writer((path) => {
			const url = new URL(path, 'https://host.example');
			if (!url.searchParams.get('cursor')) {
				return Response.json({
					requests: [
						{ member: BOB, createdAt: '2026-11-02T00:00:00Z', message: '  I ride.  ' },
						{ member: 'not a did', createdAt: 'x' }
					],
					cursor: '3'
				});
			}
			return Response.json({
				requests: [{ member: CAROL, createdAt: '2026-11-01T00:00:00Z' }],
				cursor: null
			});
		});
		const waiting = await listJoinRequests(g);
		expect(waiting.more).toBe(false);
		expect(waiting.requests).toEqual([
			{ did: BOB, createdAt: '2026-11-02T00:00:00Z', message: 'I ride.', handle: null },
			{
				did: CAROL,
				createdAt: '2026-11-01T00:00:00Z',
				message: null,
				handle: 'carol.example%3A8443.example'
			}
		]);
		expect(g.handle.mock.calls.map(([path]) => path)).toEqual([
			'/xrpc/org.atgrp.listJoinRequests?limit=100',
			'/xrpc/org.atgrp.listJoinRequests?limit=100&cursor=3'
		]);
	});

	it('stops after five pages, and says the host had more', async () => {
		const g = writer((path) => {
			const at = Number(new URL(path, 'https://host.example').searchParams.get('cursor') ?? 0);
			return Response.json({
				requests: [{ member: `did:plc:r${at}`, createdAt: '2026-11-01T00:00:00Z' }],
				cursor: String(at + 1)
			});
		});
		const waiting = await listJoinRequests(g, { handles: false });
		expect(waiting.more).toBe(true);
		expect(waiting.requests).toHaveLength(5);
		expect(g.handle).toHaveBeenCalledTimes(5);
		expect(mocks.spaceIdentity).not.toHaveBeenCalled();
	});

	it('denies by the member alone, and refuses a request no longer waiting as approving does', async () => {
		const g = writer();
		await denyJoinRequest(g, BOB);
		expect(g.handle).toHaveBeenCalledWith('/xrpc/org.atgrp.denyJoinRequest', expect.anything());
		expect(body(g.handle)).toEqual({ member: BOB });
		// Another admin may have approved them meanwhile: not reported as turned down.
		await expect(denyJoinRequest(writer(refusal('JoinRequestNotFound')), BOB)).rejects.toEqual(
			new RosterRefused('no-request')
		);
	});
});

/** The members space as the group's credential reads it: its roles, listed, and the membership,
 *  read, or none, or a read that fails. */
function heldMembership(
	value: Record<string, unknown> | null | 'down',
	roles: unknown[] = [role('member', { default: true })]
) {
	mocks.fetchWithCredential.mockImplementation(
		async (_cred: unknown, _hosts: unknown, call: SpaceCall) => {
			if (call.nsid === 'com.atproto.space.listRecords') {
				const records = call.query.collection === 'org.atgrp.role' ? roles : [];
				return Response.json({ records, cursor: null });
			}
			if (value === 'down') return new Response(null, { status: 502 });
			if (!value) return Response.json({ error: 'RecordNotFound' }, { status: 400 });
			return Response.json({ uri: 'u', cid: 'c', value });
		}
	);
}

describe('approving, as the group', () => {
	const at = new Date('2026-11-04T00:00:00Z');
	beforeEach(() => heldMembership(null));

	it("creates the requester's membership with the roles the group marks default, read at the link's host", async () => {
		heldMembership(null, [role('admin'), role('rider', { default: true })]);
		const g = writer();
		await admitMember(g, CAROL, at);
		// The group's own credential for the members space, at the host the link was approved at.
		expect(mocks.exchangeSpaceCredential).toHaveBeenCalledWith(
			{ handle: g.handle },
			MEMBERS,
			'https://host.example'
		);
		expect(g.handle).toHaveBeenCalledWith(
			'/xrpc/com.atproto.space.createRecord',
			expect.anything()
		);
		expect(body(g.handle)).toEqual({
			repo: GROUP,
			space: MEMBERS,
			collection: 'org.atgrp.membership',
			rkey: 'did:web:carol.example:8443',
			// `member` too, though not marked: everyone in a group holds it.
			record: {
				$type: 'org.atgrp.membership',
				roles: ['member', 'rider'],
				createdAt: '2026-11-04T00:00:00.000Z'
			}
		});
	});

	it('takes the host’s generic InvalidRequest as already a member only when the membership is there', async () => {
		heldMembership({ roles: ['member'], createdAt: '2026-11-01T00:00:00Z' });
		await expect(admitMember(writer(refusal('InvalidRequest')), BOB, at)).rejects.toEqual(
			new RosterRefused('already-member')
		);
		heldMembership(null);
		await expect(admitMember(writer(refusal('InvalidRequest')), BOB, at)).rejects.toMatchObject({
			status: 400,
			error: 'InvalidRequest'
		});
		// A read that fails says nothing of it either.
		heldMembership('down');
		await expect(admitMember(writer(refusal('InvalidRequest')), BOB, at)).rejects.toMatchObject({
			status: 400,
			error: 'InvalidRequest'
		});
	});
});

describe('giving a member a role, or taking it, as the group', () => {
	beforeEach(() => {
		heldMembership({ roles: ['member', 'event-poster'], createdAt: '2026-11-01T00:00:00Z' });
	});

	it('rewrites the membership read as the group, keeping its date and other roles', async () => {
		const g = writer();
		await setMemberRole(g, BOB, 'admin', true);
		// Read through the link's own credential at its host, not the admin's own sign-in.
		expect(mocks.fetchWithCredential).toHaveBeenCalledWith(expect.anything(), HOSTS, {
			host: 'https://host.example',
			audience: GROUP,
			nsid: 'com.atproto.space.getRecord',
			query: { space: MEMBERS, repo: GROUP, collection: 'org.atgrp.membership', rkey: BOB }
		});
		expect(g.handle).toHaveBeenCalledWith('/xrpc/com.atproto.space.putRecord', expect.anything());
		expect(body(g.handle).record).toEqual({
			$type: 'org.atgrp.membership',
			roles: ['member', 'event-poster', 'admin'],
			createdAt: '2026-11-01T00:00:00Z'
		});

		heldMembership({ roles: ['admin', 'event-poster'], createdAt: '2026-11-01T00:00:00Z' });
		await setMemberRole(g, BOB, 'admin', false);
		expect(body(g.handle, 1).record.roles).toEqual(['member', 'event-poster']);
	});

	it('says they are no longer a member when they are gone, or went between the read and the write', async () => {
		heldMembership(null);
		const g = writer();
		await expect(setMemberRole(g, BOB, 'admin', true)).rejects.toEqual(
			new RosterRefused('not-member')
		);
		expect(g.handle).not.toHaveBeenCalled();

		heldMembership({ roles: ['member'], createdAt: '2026-11-01T00:00:00Z' });
		// The host takes a put where there is no membership as a create, for a request.
		await expect(
			setMemberRole(writer(refusal('JoinRequestNotFound')), BOB, 'admin', true)
		).rejects.toEqual(new RosterRefused('not-member'));
	});

	it('never takes member, and writes nothing for it', async () => {
		const g = writer();
		await expect(setMemberRole(g, BOB, 'member', false)).rejects.toEqual(
			new RosterRefused('member-role')
		);
		expect(g.handle).not.toHaveBeenCalled();
	});

	it.each([
		['LastConfigurer', 'last-admin'],
		['NotAssignable', 'not-assignable'],
		['ScopeNotHeld', 'scope-not-held'],
		['MemberRole', 'member-role']
	])('names the host’s %s', async (error, reason) => {
		await expect(setMemberRole(writer(refusal(error)), BOB, 'admin', false)).rejects.toEqual(
			new RosterRefused(reason as never)
		);
	});
});

describe('removing, as the group', () => {
	it('takes the host’s generic InvalidRequest as done only when the membership is gone', async () => {
		heldMembership(null);
		await expect(removeMember(writer(refusal('InvalidRequest')), BOB)).resolves.toBe(undefined);
		heldMembership({ roles: ['member'], createdAt: '2026-11-01T00:00:00Z' });
		await expect(removeMember(writer(refusal('InvalidRequest')), BOB)).rejects.toMatchObject({
			status: 400,
			error: 'InvalidRequest'
		});
		heldMembership('down');
		await expect(removeMember(writer(refusal('InvalidRequest')), BOB)).rejects.toMatchObject({
			status: 400,
			error: 'InvalidRequest'
		});
	});
});
