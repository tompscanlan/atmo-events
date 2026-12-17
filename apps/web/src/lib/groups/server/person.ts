// A group as the signed-in person may see it, read with their own access: their
// PDS signs a delegation for the group's space, and the group host, its authority, gives a
// credential for it only to someone the space's policy lets read it. So a public group's meta
// space is read by anyone whose PDS has spaces, and a private one, and the members space, by its
// members alone. The preferred host can serve reads from the private Groups projection.
import { groupIndex, indexedMeta, indexedRoles } from './projection';
import {
	GroupsError,
	isGroupsError,
	isRefusal,
	parseMembership,
	type GroupAt as HostedGroup
} from '@atmo-dev/groups';
import {
	MEMBERSHIP_COLLECTION,
	membershipRkey,
	membersSpaceUri
} from '@atmo-dev/contrail-groups/client';
import type { CallerSession } from '#lib/private-events/server/caller.js';
import type { GroupJoinPolicy } from '../ids';
import { shownMeta, type GroupMeta } from './group';
import { groups } from './groups';

export interface PersonalMeta extends GroupMeta {
	/** From the group's config. The host treats a group with none as one that approves its
	 *  members, so this does too. */
	joinPolicy: GroupJoinPolicy;
}

/** The about record, the config and the published policy. Throws a refusal when the host does not
 *  let the person read the meta space. */
export async function readMetaAsPerson(
	caller: CallerSession,
	group: HostedGroup
): Promise<PersonalMeta> {
	const index = groupIndex(group.origin);
	const meta = index
		? await indexedMeta(index, group.did, caller)
		: await groups().person(caller).readMeta(group);
	if (!meta) throw new GroupsError('refused', 'No group metadata', { reason: 'space-not-found' });
	return { ...shownMeta(meta), joinPolicy: meta.joinPolicy ?? 'approval' };
}

/** A refusal of the permission atmo holds, by their PDS or the host: it says nothing of whether
 *  they are a member, only that they need to allow atmo again. A space that does not take this
 *  app is a refusal (`app-not-authorized`), which allowing again would not change. */
export const isPermissionRefusal = (e: unknown): boolean =>
	isGroupsError(e, 'reauthorize') && e.reason === 'no-permission';

/** A space said to be not there. The group's host, its authority, answers so for someone it does
 *  not let read it; a person's own PDS answers the same for a refusal and also when it could not
 *  reach the host: a reason to hide the space, never to act on it. */
export const isAmbiguousDenial = (e: unknown): boolean => isRefusal(e, 'space-not-found');

/** The person's own roles, from their membership in the group's members space, read with their
 *  own access at the group's host as pinned, as the package's `isMember` reads it; null when they hold
 *  none. Throws when it could not be read, a refusal included. The package reads whether there is
 *  a membership, not its roles, so this reads the record itself. */
export async function readRolesAsPerson(
	caller: CallerSession,
	group: HostedGroup
): Promise<string[] | null> {
	const index = groupIndex(group.origin);
	if (index) return indexedRoles(index, group, caller);
	const found = await groups()
		.person(caller)
		.reader(group)
		.get({
			space: membersSpaceUri(group.did),
			repo: group.did,
			collection: MEMBERSHIP_COLLECTION,
			rkey: membershipRkey(caller.did)
		});
	const membership = found && parseMembership(found.rkey, found.value);
	return membership && membership.roles.length > 0 ? membership.roles : null;
}
