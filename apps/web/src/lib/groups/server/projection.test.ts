import { env } from 'cloudflare:workers';
import { afterEach, describe, it, expect, vi } from 'vitest';
import { createGroupsIndex, type GroupsRuntime } from '@atmo-dev/contrail-groups';
import { createSqliteDatabase } from '@atmo-dev/contrail/sqlite';
import {
	groupIndex,
	readIndexedCalendar,
	unchangedSince,
	indexedRoles,
	indexedMeta,
	ROSTER_MAX_AGE_MS
} from './projection';
import { calendarSpaceUri } from '../calendar';
import { GROUP_EVENT_COLLECTION } from '../ids';

// The real index, only watched: what the projection asks of it is what these tests read.
vi.mock('@atmo-dev/contrail-groups', async (importActual) => {
	const actual = await importActual<typeof import('@atmo-dev/contrail-groups')>();
	return { ...actual, createGroupsIndex: vi.fn(actual.createGroupsIndex) };
});

const group = { did: 'did:plc:gggggggggggggggggggggggg', origin: 'https://groups.example' };
const caller = { did: 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa', scope: 'atproto', handle: vi.fn() };
const space = calendarSpaceUri(group.did);
function fixture() {
	const read = vi.fn().mockResolvedValue({ read: false, reason: 'closed' });
	const open = vi.fn().mockResolvedValue({ read: false, reason: 'refused' });
	const standing = vi.fn();
	const info = vi.fn();
	const index = { read, open, standing, info } as unknown as GroupsRuntime;
	const calendar = () =>
		readIndexedCalendar(index, caller, group.did, space, [{ collection: GROUP_EVENT_COLLECTION }]);
	return { read, open, index, standing, info, calendar };
}
describe('the group projection', () => {
	it('reopens a cold calendar for the caller and reads again with takedowns', async () => {
		const { open, read, calendar } = fixture();
		const fresh = { read: true, revision: 'fresh' };
		read.mockResolvedValueOnce({ read: false, reason: 'closed' }).mockResolvedValueOnce(fresh);
		open.mockResolvedValue({ read: true, as: caller.did });
		expect(await calendar()).toBe(fresh);
		expect(open).toHaveBeenCalledWith({
			userDid: caller.did,
			space,
			delegation: expect.any(Function)
		});
		expect(read).toHaveBeenCalledTimes(2);
		expect(read).toHaveBeenLastCalledWith(
			expect.objectContaining({ userDid: caller.did, takedowns: true, space })
		);
	});
	it('never reads again after a host refusal', async () => {
		const { read, calendar } = fixture();
		expect(await calendar()).toBeNull();
		expect(read).toHaveBeenCalledTimes(1);
	});
	it('stops after one retry when a grant changes during a read', async () => {
		const { read, open, calendar } = fixture();
		open.mockResolvedValue({ read: true, as: caller.did });
		expect(await calendar()).toBeNull();
		expect(read).toHaveBeenCalledTimes(2);
	});
	it('does not reopen an unavailable snapshot', async () => {
		const { open, read, calendar } = fixture();
		read.mockResolvedValue({ read: false, reason: 'unavailable' });
		await expect(calendar()).rejects.toMatchObject({ kind: 'unavailable' });
		expect(open).not.toHaveBeenCalled();
	});
	it('confirms a read with a second that lists nothing, only on the same revision', async () => {
		const { read, index } = fixture();
		const view = { userDid: caller.did, group: group.did, space };
		const first = { read: true, revision: 'one', view } as never;
		read.mockResolvedValueOnce({ read: true, revision: 'one' });
		expect(await unchangedSince(index, first)).toBe(true);
		expect(read).toHaveBeenLastCalledWith(view);
		read.mockResolvedValueOnce({ read: true, revision: 'two' });
		expect(await unchangedSince(index, first)).toBe(false);
		read.mockResolvedValueOnce({ read: false, reason: 'closed' });
		expect(await unchangedSince(index, first)).toBe(false);
	});
	it('does not release stale roles', async () => {
		const { open, index, standing } = fixture();
		open.mockResolvedValue({ read: true, as: caller.did });
		standing.mockResolvedValue({ member: true, fresh: false, roles: ['admin'] });
		await expect(indexedRoles(index, group, caller)).rejects.toMatchObject({ kind: 'unavailable' });
	});
	it('uses the identity granted by the host for public metadata', async () => {
		const { open, index, info } = fixture();
		open.mockResolvedValue({ read: true, via: 'public' });
		await indexedMeta(index, group.did, caller);
		expect(info).toHaveBeenCalledWith({ group: group.did, userDid: undefined });
	});
});

it.each([{ GROUPS: 'true' }, { GROUP_HOST_URL: 'https://preferred.example' }])(
	'requires dedicated storage under %j even at a different host',
	(settings) => {
		const saved = {
			GROUPS: env.GROUPS,
			GROUP_HOST_URL: env.GROUP_HOST_URL,
			GROUPS_DB: env.GROUPS_DB,
			GROUP_HOSTS_BLOCKED: env.GROUP_HOSTS_BLOCKED
		};
		try {
			Object.assign(env, settings, { GROUPS_DB: undefined });
			expect(() => groupIndex(group.origin)).toThrow('dedicated database');
			Object.assign(env, { GROUP_HOSTS_BLOCKED: group.origin });
			expect(() => groupIndex(group.origin)).toThrow('Blocked group host');
		} finally {
			Object.assign(env, saved);
		}
	}
);

describe('how long a removed member may still read', () => {
	it('lets the index trust a synced roster for a minute, not its default hour', () => {
		const saved = {
			GROUPS: env.GROUPS,
			GROUPS_DB: env.GROUPS_DB,
			SPACES_CREDENTIAL_ENCRYPTION_KEY: env.SPACES_CREDENTIAL_ENCRYPTION_KEY
		};
		try {
			Object.assign(env, {
				GROUPS: 'true',
				GROUPS_DB: createSqliteDatabase(':memory:'),
				SPACES_CREDENTIAL_ENCRYPTION_KEY: 'test'
			});
			groupIndex(group.origin);
			expect(ROSTER_MAX_AGE_MS).toBe(60_000);
			expect(createGroupsIndex).toHaveBeenCalledWith(
				expect.objectContaining({ rosterMaxAgeMs: ROSTER_MAX_AGE_MS })
			);
		} finally {
			Object.assign(env, saved);
		}
	});
});

describe("a person's own server refusing to sign for a group's space", () => {
	const kept = { ...env };
	afterEach(() => {
		for (const key of ['GROUPS', 'GROUPS_DB', 'SPACES_CREDENTIAL_ENCRYPTION_KEY'] as const)
			Object.assign(env, { [key]: kept[key] });
	});
	/** The real index, as `open` asks it for a delegation first thing, over an empty database. */
	function realIndex() {
		Object.assign(env, {
			GROUPS: 'true',
			GROUPS_DB: createSqliteDatabase(':memory:'),
			SPACES_CREDENTIAL_ENCRYPTION_KEY: 'test'
		});
		return groupIndex(group.origin);
	}
	const answering = (status: number, error: string) => ({
		...caller,
		handle: vi.fn(async () => Response.json({ error }, { status }))
	});

	it('reads one it conceals as the space not being there, which is no reason to allow atmo again', async () => {
		const index = realIndex();
		expect(await indexedMeta(index, group.did, answering(400, 'SpaceNotFound'))).toBeNull();
		await expect(indexedRoles(index, group, answering(400, 'SpaceNotFound'))).rejects.toMatchObject(
			{ kind: 'refused', reason: 'space-not-found' }
		);
	});

	it('still asks for the permission when it is missing', async () => {
		const index = realIndex();
		for (const error of ['ScopeMissingError', 'ScopeMissing']) {
			await expect(indexedMeta(index, group.did, answering(403, error))).rejects.toMatchObject({
				kind: 'reauthorize',
				reason: 'no-permission'
			});
		}
	});
});
