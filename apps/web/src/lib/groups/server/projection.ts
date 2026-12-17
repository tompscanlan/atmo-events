import { env, waitUntil } from 'cloudflare:workers';
import { PUBLIC_PLC_URL } from '$app/env/public';
import {
	createGroupsIndex,
	type GroupReadList,
	type GroupsRuntime
} from '@atmo-dev/contrail-groups';
import { type GroupAt, metaSpaceUri, membersSpaceUri } from '@atmo-dev/contrail-groups/client';
import { GroupsError } from '@atmo-dev/groups';
import { createSpacesWorker } from '@atmo-dev/contrail-spaces/worker';
import { getDelegationToken } from '@atmo-dev/contrail-spaces/consumer';
import { atprotoNetwork } from '#lib/atproto/network.js';
import { DEV_PORT } from '#lib/atproto/settings.js';
import { calendarLexicons } from '#lib/private-events/server/calendar-lexicons.js';
import { eventForProjection } from '#lib/private-events/server/projection-record.js';
import type { CallerSession } from '#lib/private-events/server/caller.js';
import {
	EVENT_COLLECTION,
	RSVP_COLLECTION,
	PRIVATE_CALENDAR_TYPE
} from '#lib/private-events/ids.js';
import { groupHostUrl } from './enabled';
import { hostBlocked } from './groups';

// Group calendars and invitation calendars share a Space type but have different
// policy authorities. Keep their databases, credentials and access hooks separate.
function makeIndex(host: string) {
	const database = 'GROUPS_DB';
	const index = createGroupsIndex({ hosts: [host], database });
	const endpoint = env.OAUTH_PUBLIC_URL || `http://127.0.0.1:${DEV_PORT}`;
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
			service: {
				endpoint,
				audience: endpoint.startsWith('https://')
					? `did:web:${new URL(endpoint).hostname}#groups`
					: 'did:web:localhost#groups'
			},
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

// Other hosts retain live reads. Never retry a failed indexed read through the live client.
export function groupIndex(origin: string): GroupsRuntime | null {
	if (env.GROUPS_PROJECTION !== 'on' || groupHostUrl()?.origin !== origin) return null;
	if (hostBlocked(origin)) throw new GroupsError('not-a-group-host', 'Blocked group host');
	if (
		!env.GROUPS_DB ||
		env.GROUPS_DB === env.DB ||
		env.GROUPS_DB === env.SPACES_DB ||
		!env.SPACES_CREDENTIAL_ENCRYPTION_KEY
	)
		throw new GroupsError('unavailable', 'Groups needs a dedicated database and credential key');
	if (cached?.host !== origin) cached = { host: origin, index: makeIndex(origin) };
	return cached.index.integrated(env as never, background);
}

function delegationFor(caller: CallerSession) {
	return (space: string) => getDelegationToken(caller, space);
}

async function openFor(index: GroupsRuntime, space: string, caller?: CallerSession) {
	const opened = await index.open({
		space,
		...(caller ? { userDid: caller.did, delegation: delegationFor(caller) } : {})
	});
	if (opened.read) return opened;
	if (opened.reason === 'refused') return null;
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
		delegation: delegationFor(caller),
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

// Withdrawal must still work if the group no longer exists or has revoked
// access. Only refresh an existing projection after the PDS accepted a delete.
export async function afterWithdrawal(group: string, space: string, repo: string) {
	if (env.GROUPS_PROJECTION !== 'on') return;
	const host = groupHostUrl()?.origin;
	if (host) await groupIndex(host)?.changed({ group, space, repo });
}
