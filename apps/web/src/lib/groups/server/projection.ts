import { env, waitUntil } from 'cloudflare:workers';
import { PUBLIC_PLC_URL } from '$app/env/public';
import {
	createGroupsIndex,
	type GroupRead,
	type GroupReadList,
	type GroupsRuntime
} from '@atmo-dev/contrail-groups';
import { type GroupAt, GroupsError } from '@atmo-dev/groups';
import { metaSpaceUri, membersSpaceUri } from '@atmo-dev/groups/ids';
import { createSpacesWorker } from '@atmo-dev/contrail-spaces/worker';
import { getDelegationToken, PdsRequestError } from '@atmo-dev/contrail-spaces/consumer';
import { atprotoNetwork } from '#lib/atproto/network.js';
import { calendarLexicons } from '#lib/private-events/server/calendar-lexicons.js';
import { eventForProjection } from '#lib/private-events/server/projection-record.js';
import type { CallerSession } from '#lib/private-events/server/caller.js';
import {
	EVENT_COLLECTION,
	RSVP_COLLECTION,
	PRIVATE_CALENDAR_TYPE
} from '#lib/private-events/ids.js';
import { groups } from './groups';
import { errorKind } from './xrpc';

/** How old the synced roster may be before a visitor's access is checked with their group host
 *  again, which is also how long a member who was removed can still read what is stored here. The
 *  library's default is an hour. A minute costs a host exchange and a delegation from the
 *  visitor's own server for each visitor who arrives after it, until one of them has refreshed the
 *  roster, which is stored and shared; those who come after read locally. */
export const ROSTER_MAX_AGE_MS = 60_000;

// Group calendars and invitation calendars share a Space type but have different
// policy authorities. Keep their databases, credentials and access hooks separate.
function makeIndex(host: string) {
	const database = 'GROUPS_DB';
	const index = createGroupsIndex({ hosts: [host], database, rosterMaxAgeMs: ROSTER_MAX_AGE_MS });
	const spaces = createSpacesWorker(
		index.extend({
			projection: {
				namespace: 'rsvp.atmo.groups',
				profiles: [],
				constellation: false,
				collections: {
					event: { collection: EVENT_COLLECTION, validate: true },
					rsvp: { collection: RSVP_COLLECTION, validate: true }
				},
				validation: { verifyCid: true, strict: true }
			},
			lexicons: calendarLexicons,
			prepareRecord: { [EVENT_COLLECTION]: eventForProjection },
			bindings: { database },
			spaceTypes: {
				[PRIVATE_CALENDAR_TYPE]: index.contentType([EVENT_COLLECTION, RSVP_COLLECTION])
			},
			protocol: {
				...(PUBLIC_PLC_URL ? { plcUrl: PUBLIC_PLC_URL } : {}),
				fetch: (input, init) => {
					const { fetch: send } = atprotoNetwork();
					return send(input, init);
				}
			},
			notificationRegistration: 'disabled'
		})
	);
	index.attach(spaces);
	return index;
}
let cached: { host: string; index: ReturnType<typeof makeIndex> } | undefined;
const background = {
	waitUntil(task: Promise<unknown>) {
		waitUntil(task.catch(() => {}));
	},
	passThroughOnException() {}
} as unknown as ExecutionContext;

// Callers resolve the group's host before opening its pinned index.
export function groupIndex(origin: string): GroupsRuntime {
	if (groups().allowedOrigin(origin) !== origin)
		throw new GroupsError('not-a-group-host', 'Blocked group host');
	if (
		!env.GROUPS_DB ||
		env.GROUPS_DB === env.DB ||
		env.GROUPS_DB === env.INVITES_DB ||
		env.GROUPS_DB === env.SPACES_DB ||
		!env.SPACES_CREDENTIAL_ENCRYPTION_KEY
	)
		throw new GroupsError('unavailable', 'Groups needs a dedicated database and credential key');
	if (cached?.host !== origin) cached = { host: origin, index: makeIndex(origin) };
	return cached.index.integrated(env as never, background);
}

/** Tells the index of a change its host or the person's own server already took, which stands
 *  whatever happens here. A failure is logged by its kind and not thrown: the next read past the
 *  roster window asks the host again, so nobody reads longer than `ROSTER_MAX_AGE_MS` on a copy
 *  that missed it. `what` says what was taken, for the log. Whether the index was told. */
export async function afterAccepted(
	what: string,
	update: () => Promise<unknown>
): Promise<boolean> {
	try {
		await update();
		return true;
	} catch (e) {
		console.error(`[groups] ${what}, but the index was not told: ${errorKind(e)}`);
		return false;
	}
}

/** The caller's delegations for the index, and whether their own server last refused to sign one
 *  by saying the space is not there. It says so for a space it will not sign for, and also when it
 *  could not reach the group's host: the index counts any refusal there as one to sign in again
 *  for, which would tell someone who is merely not let in to allow atmo again. */
function delegationFor(caller: CallerSession) {
	let concealed = false;
	return {
		delegation: async (space: string) => {
			concealed = false;
			try {
				return await getDelegationToken(caller, space);
			} catch (e) {
				concealed = e instanceof PdsRequestError && e.code === 'SpaceNotFound';
				throw e;
			}
		},
		get concealed() {
			return concealed;
		}
	};
}

/** The person's own delegations, for the index to read back a write of theirs that their server
 *  already took when it holds no credential to sync the space with. */
export function ownDelegation(caller: CallerSession): (space: string) => Promise<string> {
	return delegationFor(caller).delegation;
}

async function openFor(index: GroupsRuntime, space: string, caller?: CallerSession) {
	const minted = caller ? delegationFor(caller) : null;
	const opened = await index.open({
		space,
		...(caller && minted ? { userDid: caller.did, delegation: minted.delegation } : {})
	});
	if (opened.read) return opened;
	if (opened.reason === 'refused') return null;
	// Only a missing grant is one to ask for again.
	if (opened.reason === 'reauthorize' && minted?.concealed) return null;
	if (opened.reason === 'reauthorize')
		throw new GroupsError('reauthorize', 'New grant needed', { reason: 'no-permission' });
	throw new GroupsError('unavailable', 'Group access could not be checked');
}

export async function indexedMeta(index: GroupsRuntime, group: string, caller?: CallerSession) {
	const opened = await openFor(index, metaSpaceUri(group), caller);
	if (!opened) return null;
	return index.info({ group, userDid: opened.as });
}

export async function indexedRoles(index: GroupsRuntime, group: GroupAt, caller: CallerSession) {
	const opened = await openFor(index, membersSpaceUri(group.did), caller);
	if (!opened)
		throw new GroupsError('refused', 'Members unavailable', { reason: 'space-not-found' });
	const standing = await index.standing({ group: group.did, userDid: caller.did });
	if (!standing?.fresh) throw new GroupsError('unavailable', 'Membership is stale');
	return standing.member ? standing.roles : null;
}

/** Cold visits prove this visitor's access to both Spaces, then read a new
 * snapshot. A failed decision never releases the initial snapshot. */
export async function readIndexedCalendar(
	index: GroupsRuntime,
	caller: CallerSession,
	group: string,
	space: string,
	lists: GroupReadList[]
) {
	const request = {
		userDid: caller.did,
		group,
		space,
		takedowns: true,
		lists
	};
	let snapshot = await index.read(request);
	if (!snapshot.read && snapshot.reason === 'closed') {
		if (!(await openFor(index, space, caller))) return null;
		snapshot = await index.read(request);
	}
	if (snapshot.read) return snapshot;
	if (snapshot.reason === 'closed') return null;
	throw new GroupsError('unavailable', 'The group calendar could not be read');
}

/** Whether the person may still read what `snapshot` was read from, and nothing it was decided on
 *  has changed since. Ask after anything awaited between the read and the reply: a read that no
 *  longer holds, or holds on other evidence, releases nothing. */
export async function unchangedSince(
	index: GroupsRuntime,
	snapshot: Extract<GroupRead, { read: true }>
): Promise<boolean> {
	const { userDid, group, space } = snapshot.view;
	const now = await index.read({ userDid, group, space });
	return now.read && now.revision === snapshot.revision;
}
