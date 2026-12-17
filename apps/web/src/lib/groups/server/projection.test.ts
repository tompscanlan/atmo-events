import { env } from 'cloudflare:workers';
import { describe, it, expect, vi } from 'vitest';
import type { GroupsRuntime } from '@atmo-dev/contrail-groups';
import { groupIndex, readIndexedCalendar, indexedRoles, indexedMeta } from './projection';
import { calendarSpaceUri } from '../calendar';
import { GROUP_EVENT_COLLECTION } from '../ids';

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
