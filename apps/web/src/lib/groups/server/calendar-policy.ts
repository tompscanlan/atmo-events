// The calendar space's policy: the one atmo makes for a group's members-only events, and what atmo
// needs of a calendar's policy to use it, whoever made it. Both are here and nowhere else, so what
// members-only events need of a calendar (who reads it, who is in its writer set, who posts as the
// group) changes in one place, for the calendars atmo makes and the ones it finds alike.
//
// Writing an event there as the group takes a grant in that space's own policy, since the group
// host counts a role record's `space:` permissions there only for labels (Policy::writes and
// label_writes in its rbac.rs), though the spec counts them too.
import { holdsSpace, type GroupPolicy } from '@atmo-dev/groups';
import { ADMIN_ROLE, MEMBER_ROLE } from '@atmo-dev/groups/ids';
import { CALENDAR_SPACE_TYPE, calendarSkeyOf } from '../calendar';
import { GROUP_EVENT_COLLECTION, SELF_KEY } from '../ids';

/** The calendar space's policy: private; admins write its events as the group; members read it.
 *  No role has `write`, which says only who is in the space's writer set, whose own records sync
 *  to every reader: a member's RSVP goes into their own repo in the space through their own PDS,
 *  and is read back from there, so it needs no `write`, and with it every member's RSVPs would
 *  reach every other member. Writing as the group takes only `permissions`. Admins read it too:
 *  the group host puts `member` on every membership, but the spec gives a group's creator only
 *  `admin`, and a person may grant only the `read` they hold there. */
export const CALENDAR_POLICY: GroupPolicy = {
	publicRead: false,
	unlisted: false,
	grants: [
		{
			role: ADMIN_ROLE,
			read: true,
			write: false,
			permissions: [`space:${CALENDAR_SPACE_TYPE}?collection=${GROUP_EVENT_COLLECTION}`]
		},
		{ role: MEMBER_ROLE, read: true, write: false, permissions: [] }
	]
};

const EVENT_WRITES = ['create', 'update', 'delete'] as const;

/** Whether a permission in the policy of the group's calendar space keyed `skey` lets its holder
 *  write events there as the group, as the host reads one there: every write, of events, at that
 *  space, by the package's reading of a `space:` scope. */
function postsEvents(permission: string, groupDid: string, skey: string): boolean {
	const space = { authority: groupDid, type: CALENDAR_SPACE_TYPE, key: skey };
	return EVENT_WRITES.every((action) =>
		holdsSpace(permission, { space, self: groupDid, action, collection: GROUP_EVENT_COLLECTION })
	);
}

/** What a calendar's policy is for members-only events. `readable`: anyone may read it, or its
 *  policy is not a group's, which may let anyone. `ready`: atmo may use it. `unusable`: private,
 *  but not one atmo may use. */
export interface PolicyFit {
	state: 'readable' | 'ready' | 'unusable';
	/** The roles whose grant lets a link post events as the group; empty unless `ready`. */
	posters: string[];
	/** Whether members read it and no role writes there, which a calendar must for atmo to use it. */
	membersRead: boolean;
}

/** What posting needs of the policy of `space`, as the host keeps it (null for one that is not a
 *  group's): a grant whose permissions write events there as the group, as the host gives a link
 *  at its approval from the approving person's roles' grants, and members reading the space, for
 *  whom the events are, `readers` being the roles members hold. */
export function policyFit(
	groupDid: string,
	space: string,
	policy: GroupPolicy | null,
	readers: string[] = [MEMBER_ROLE]
): PolicyFit {
	if (!policy || policy.publicRead) return { state: 'readable', posters: [], membersRead: false };
	const skey = calendarSkeyOf(space, groupDid) ?? SELF_KEY;
	const posters = policy.grants
		.filter((grant) => grant.permissions.some((p) => postsEvents(p, groupDid, skey)))
		.map((grant) => grant.role);
	// A role with `write` puts its holders' records there, a member's RSVP among them, in the
	// writer set, whose records reach every reader: no calendar for answers kept from other members.
	const writers = policy.grants.some((grant) => grant.write);
	const membersRead =
		!writers && policy.grants.some((grant) => readers.includes(grant.role) && grant.read);
	return membersRead && posters.length > 0
		? { state: 'ready', posters, membersRead }
		: { state: 'unusable', posters: [], membersRead };
}
