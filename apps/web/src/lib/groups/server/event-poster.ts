// "Event poster": the role atmo makes the first time an admin gives it to someone, so a group can let
// members post its events without making them admins. Its record lets its holders post the group's
// public events; a grant in the policy of the calendar atmo posts members-only events to lets them
// post those too. Each is written as the group, through the admin's link, at the host it was
// approved at, which checks the admin's roles at each.
import { EVENT_POSTER_ROLE, GROUP_ROLE_COLLECTION, membersSpaceUri } from '../ids';
import { EVENT_POSTER_RECORD } from '../roster';
import type { GroupWriter } from './context';
import { letRolePostMembersOnly } from './group-events';
import { membersSpace, RosterRefused } from './roster';
import { xrpc, XrpcError } from './xrpc';

/** Makes the role when the group has none by that ID, and lets it post the group's members-only
 *  events when they are on and it may not yet. Done before the role is given, so nobody holds it
 *  while it does less than it says; giving it again finishes what stopped partway. A role by that
 *  ID made at the group host is used as it is. */
export async function readyEventPoster(writer: GroupWriter): Promise<void> {
	const made = async () =>
		(
			await membersSpace({ handle: writer.handle }, writer.did, writer.spaces).list(
				GROUP_ROLE_COLLECTION
			)
		).some(({ rkey }) => rkey === EVENT_POSTER_ROLE);
	if (!(await made())) {
		try {
			await xrpc(writer.handle, 'com.atproto.space.createRecord', {
				body: {
					repo: writer.did,
					space: membersSpaceUri(writer.did),
					collection: GROUP_ROLE_COLLECTION,
					rkey: EVENT_POSTER_ROLE,
					record: EVENT_POSTER_RECORD
				}
			});
		} catch (e) {
			// `InvalidRequest` is the group host's generic error, which it also gives for a second
			// record by that key: one another admin made since the read is used.
			const invalid = e instanceof XrpcError && e.status === 400 && e.error === 'InvalidRequest';
			if (!invalid || !(await made().catch(() => false))) throw e;
		}
	}
	if ((await letRolePostMembersOnly(writer, EVENT_POSTER_ROLE)) === 'unchecked') {
		throw new RosterRefused('calendar-unchecked');
	}
}
