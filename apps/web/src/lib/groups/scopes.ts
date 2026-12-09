// The permissions groups need: the person's own sign-in, to join a group, and a session signed in
// as a group, read from the scope its group host granted it. The host narrows what this site asks
// for to what the approving person's roles allow, and gives back a concrete scope (`authority=self`
// becomes the group's DID), so the granted scope, not the asked one, says which controls a page
// offers. The host checks the person's roles again at each write, so a role taken away since the
// approval is still refused then. Values and pure checks only, so the OAuth config, pages and tests
// can import them.
import {
	CONFIRMED_GROUPS_SCOPE,
	GROUP_MEMBERS_READ_SCOPE,
	GROUP_META_READ_SCOPE,
	holdsConfirmationGrant,
	holdsConfirmedGroups,
	holdsMetaRead,
	holdsParticipate as holdsJoinAndLeave,
	holdsRepoWrites,
	holdsRpc,
	holdsSpace,
	JOIN_REQUEST_SCOPE,
	MY_GROUPS_SCOPE,
	PARTICIPATE_SET_SCOPE
} from '@atmo-dev/groups';
import { GET_ACTOR_GROUPS, GET_JOIN_REQUEST, membersSpaceUri } from '@atmo-dev/groups/ids';
import { GUEST_SCOPE, GUEST_SCOPES, holdsGuestGrant } from '../private-events/scopes.ts';
import { CALENDAR_SPACE_TYPE } from './calendar.ts';
import { GROUP_EVENT_COLLECTION } from './ids.ts';

// The scope strings and the checks of a granted scope are @atmo-dev/groups'. Here: which of them
// this site asks for, and the two questions its pages put to a granted scope.

export {
	CONFIRMED_GROUPS_SCOPE,
	GROUP_META_READ_SCOPE,
	holdsConfirmationGrant,
	holdsConfirmedGroups,
	holdsMetaRead,
	holdsRpc,
	JOIN_REQUEST_SCOPE,
	PARTICIPATE_SET_SCOPE
};

/** The group host's own method listing the groups a person is in, not the spec's, which has none
 *  (bluesky-social/group-host's `org.atgrp.internal.getActorGroups`). */
export const ACTOR_GROUPS_NSID = GET_ACTOR_GROUPS;

/** The group host's own method reading back the person's own request to join while it waits, which
 *  the spec has no way to do (`org.atgrp.internal.getJoinRequest`). */
export const JOIN_REQUEST_NSID = GET_JOIN_REQUEST;

// ---- the person's own permissions, all of them here ----
//
// The spec's own permission set (`PARTICIPATE_SET_SCOPE`), with the group host's methods it lacks
// beside it. Every rpc grant is for any audience, since a group may live at any group host; each
// call's service auth is still minted for the one host being called. The set also grants what
// nothing here uses: the person's invite inbox, the spec's three moderation methods and the
// confirmation's update.

/** "Your groups", by the host's own method, which the spec does not have. */
export const YOUR_GROUPS_SCOPE = MY_GROUPS_SCOPE;

/** What a person is asked for at their first group action: joining, or seeing their groups. */
export const PARTICIPATE_SCOPES: readonly string[] = [
	PARTICIPATE_SET_SCOPE,
	YOUR_GROUPS_SCOPE,
	JOIN_REQUEST_SCOPE,
	CONFIRMED_GROUPS_SCOPE
];

/** A member reads the group's members-only events, and RSVPs to them in their own repo in its
 *  calendar space, with private events' guest scope: the calendar space has their type. */
export const MEMBERS_ONLY_PERSON_SCOPES: readonly string[] = GUEST_SCOPES;

/** What joining a group asks for: the participate grants, and what seeing the group's members-only
 *  events takes. */
export const JOIN_SCOPES: readonly string[] = [
	...PARTICIPATE_SCOPES,
	...MEMBERS_ONLY_PERSON_SCOPES
];

/** Declared in the person's client metadata while groups are on; each asked for only when they
 *  first act in a group, never at sign-in. Private events declare the guest scope too: the OAuth
 *  config declares it once. */
export const GROUP_PERSON_SCOPES: readonly string[] = [...PARTICIPATE_SCOPES, GUEST_SCOPE];

/** Whether the person's sign-in holds all a group page asks of it: the spec's set as a PDS hands it
 *  back expanded, or the same grants one by one, with "your groups" and their own request read
 *  back. Their PDS's list of the groups they confirmed in is left out, so a sign-in granted before
 *  it was asked is not sent back to their server for it: "Your groups" goes by the hosts' lists,
 *  and the next ask brings it. */
export function holdsParticipate(scope: string): boolean {
	return (
		holdsJoinAndLeave(scope) &&
		holdsRpc(scope, ACTOR_GROUPS_NSID) &&
		holdsRpc(scope, JOIN_REQUEST_NSID)
	);
}

/** Whether the person's sign-in holds all that joining asks for (`JOIN_SCOPES`), what
 *  `holdsParticipate` leaves out too: a sign-in granted before some of it was asked is sent to their
 *  server for all of it when they next press Join, and joins with whatever it then holds. */
export function holdsJoin(scope: string): boolean {
	return holdsParticipate(scope) && holdsGuestGrant(scope) && holdsConfirmedGroups(scope);
}

// A group session's read of the group's meta space is `GROUP_META_READ_SCOPE`, its own scope so
// that a member whose roles grant no writes keeps it. It names the space's key, which is always
// `self`: the host's approval page shows one row per space type, owner and key, and two rows for
// the one space, one with the key and one without, break it.

/** The calendar's permission set, the one a person's own sign-in asks for: making, changing and
 *  deleting events and RSVPs. A group host gives a group's session the parts of it the approving
 *  member's roles allow, so a role that may post events but not write RSVPs keeps the event writes,
 *  and hands them back as `repo:` grants, one for each collection, the set expanded. Nothing here
 *  writes an RSVP as a group. No set covers the meta read or image uploads, which stay scopes of
 *  their own. */
export const GROUP_CALENDAR_SET_SCOPE = 'include:community.lexicon.calendar.authFull';

/** Whether `scope` lets a session make, change and delete records of `collection` in its repo. */
export const grantsRepoWrites = holdsRepoWrites;

// ---- members-only events, as the group ----

/** A read of the group's members space, for its index of its spaces, the `org.atgrp.space` records
 *  there, to see which calendars it already has before turning members-only events on. Read only.
 *  A read of a space is of all of it, so the host's approval page shows it as what it is: a read of
 *  the members space, the roster too. Keyed `self`, as every members-space scope here is. The host
 *  keeps it for a member whose roles read the members space, which every member's do. */
export const GROUP_SPACE_INDEX_SCOPE = GROUP_MEMBERS_READ_SCOPE;

/** Whether a granted scope reads the group's index of its spaces: a members-space read. */
export function grantsSpaceIndexRead(scope: string, groupDid: string): boolean {
	return holdsSpace(scope, { space: membersSpaceUri(groupDid), self: groupDid, action: 'read' });
}

/** The group's calendar spaces at any key: the one used may be one another app made, under a key
 *  of its own, and a client's metadata names its scopes once for every group. Both name no key, so
 *  every scope for the type names the same one, as the host's approval page needs. */
const CALENDAR_ANY_KEY = `space:${CALENDAR_SPACE_TYPE}?authority=self`;

/** Making the group's calendar space, and its events there, read, written and deleted as the group;
 *  and reading which calendar spaces the group has, before making one. Making it names `read`,
 *  since a space scope naming no action grants every write to every collection its type declares.
 *  Its own type only, not every space (`space:*`). The host keeps the second only while one of the
 *  group's calendar spaces is there at the approval whose own policy lets the approving person's
 *  roles post events, so a link approved before there was one is approved once more after; each
 *  write is still checked against the policy of the space it goes to. */
export const MEMBERS_ONLY_SCOPES: readonly string[] = [
	`${CALENDAR_ANY_KEY}&action=read&manage=create`,
	`${CALENDAR_ANY_KEY}&collection=${GROUP_EVENT_COLLECTION}&action=read&action=create&action=update&action=delete`,
	GROUP_SPACE_INDEX_SCOPE
];

/** The keys a granted scope's space grants name, each one a key a calendar grant may be read at,
 *  and `*` for any. A host may hand the keyless scope asked for back named to one key, which is the
 *  same grant for that calendar: the host still refuses a write at any other key, and this site
 *  says so then. */
function namedKeys(scope: string): string[] {
	const keys = new Set(['*']);
	for (const token of scope.split(/\s+/)) {
		if (!token.startsWith('space:') || !token.includes('?')) continue;
		const skey = new URLSearchParams(token.slice(token.indexOf('?') + 1)).get('skey');
		if (skey) keys.add(skey);
	}
	return [...keys];
}

type CalendarQuery = Omit<Parameters<typeof holdsSpace>[1], 'space' | 'self'>;

/** Whether `scope` holds what `query` asks of one of the group's calendar spaces, at some key. */
function holdsCalendar(scope: string, groupDid: string, ...queries: CalendarQuery[]): boolean {
	return namedKeys(scope).some((key) =>
		queries.every((query) =>
			holdsSpace(scope, {
				...query,
				space: { authority: groupDid, type: CALENDAR_SPACE_TYPE, key },
				self: groupDid
			})
		)
	);
}

export interface MembersOnlyAbilities {
	/** Make the group's calendar space, which turns members-only events on. */
	turnOnMembersOnly: boolean;
	/** Read, post, edit and delete the group's members-only events. */
	membersOnly: boolean;
	/** Read which calendars the group already has, before turning them on. */
	readSpaceIndex: boolean;
}

export function grantsMembersOnly(scope: string, groupDid: string): MembersOnlyAbilities {
	const event = (action: 'create' | 'update' | 'delete') => ({
		action,
		collection: GROUP_EVENT_COLLECTION
	});
	return {
		turnOnMembersOnly: holdsCalendar(scope, groupDid, { manage: 'create' }),
		membersOnly: holdsCalendar(
			scope,
			groupDid,
			{ action: 'read' },
			event('create'),
			event('update'),
			event('delete')
		),
		readSpaceIndex: grantsSpaceIndexRead(scope, groupDid)
	};
}

/** What the page offers someone who linked the group. */
export interface GroupAbilities extends MembersOnlyAbilities {
	/** Post, edit and delete the group's public events. */
	post: boolean;
}

export function groupAbilities(scope: string, groupDid: string): GroupAbilities {
	return {
		post: grantsRepoWrites(scope, GROUP_EVENT_COLLECTION),
		...grantsMembersOnly(scope, groupDid)
	};
}
