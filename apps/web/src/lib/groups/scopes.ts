// The permissions groups need: the person's own sign-in, to join a group, and a session signed in
// as a group, read from the scope its group host granted it. The host narrows what this site asks
// for to what the approving person's roles allow, and gives back a concrete scope (`authority=self`
// becomes the group's DID), so the granted scope, not the asked one, says which controls a page
// offers. The host checks the person's roles again at each write, so a role taken away since the
// approval is still refused then. Values and pure checks only, so the OAuth config, pages and tests
// can import them.
import {
	GROUP_ABOUT_COLLECTION,
	GROUP_CONFIG_COLLECTION,
	GROUP_CONFIRMATION_COLLECTION,
	GROUP_EVENT_COLLECTION,
	GROUP_MEMBERSHIP_COLLECTION,
	GROUP_ROLE_COLLECTION,
	MEMBERS_SPACE_TYPE,
	META_SPACE_TYPE,
	SPACE_SKEY
} from './ids.ts';
import { GUEST_SCOPE, GUEST_SCOPES, holdsGuestGrant } from '#lib/private-events/scopes.js';
import { CALENDAR_SPACE_TYPE } from './calendar';
import { managesAny, type MemberActions } from './roster';

/** The spec's methods for a person's own membership, each by their service auth for the host. */
export const REQUEST_JOIN_NSID = 'org.atgrp.requestJoin';
export const CANCEL_JOIN_REQUEST_NSID = 'org.atgrp.cancelJoinRequest';
export const LEAVE_GROUP_NSID = 'org.atgrp.leaveGroup';

/** The group host's own method listing the groups a person is in, not the spec's, which has none
 *  (bluesky-social/group-host's `org.atgrp.internal.getActorGroups`). */
export const ACTOR_GROUPS_NSID = 'org.atgrp.internal.getActorGroups';

/** The group host's own method reading back the person's own request to join while it waits, which
 *  the spec has no way to do (`org.atgrp.internal.getJoinRequest`). */
export const JOIN_REQUEST_NSID = 'org.atgrp.internal.getJoinRequest';

// ---- the person's own permissions, all of them here ----
//
// The spec's own permission set, with the group host's methods it lacks beside it. Every rpc grant
// is for any audience, since a group may live at any group host; each call's service auth is still
// minted for the one host being called, its did:web (./server/host-api.ts).

/** The spec's `org.atgrp.authParticipate`: any group's meta space read (its name, how it takes
 *  members, and whether it is public); the person's own confirmation in any group's members space
 *  (written when they join, deleted when they leave, and that space read, for whether they are a
 *  member); and the spec's join, cancel a request and leave. It also grants what nothing here uses:
 *  the person's invite inbox (read, and making it), the spec's three moderation methods and the
 *  confirmation's update. The person's PDS reads the set from its published lexicon, and turns the
 *  whole ask away when it can't. */
export const PARTICIPATE_SET_SCOPE = 'include:org.atgrp.authParticipate';

/** "Your groups", by the host's own method, which the spec does not have. */
export const YOUR_GROUPS_SCOPE = `rpc:${ACTOR_GROUPS_NSID}?aud=*`;

/** Their own request to join read back, so a page stops saying it waits once it is decided. */
export const JOIN_REQUEST_SCOPE = `rpc:${JOIN_REQUEST_NSID}?aud=*`;

/** "Your groups" also from their own PDS: the members spaces it lists them as having written in
 *  (`com.atproto.space.listSpaces`). A listing names no key, so their PDS needs a grant at any key,
 *  which the confirmation's, keyed `self`, is not; `read_self` lists them and reads only their own
 *  records. */
export const CONFIRMED_GROUPS_SCOPE = `space:${MEMBERS_SPACE_TYPE}?authority=*&action=read_self`;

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
 *  first act in a group, never at sign-in. */
export const GROUP_PERSON_SCOPES: readonly string[] = [...PARTICIPATE_SCOPES, GUEST_SCOPE];

/** Whether the person's granted scope lets their PDS vouch for them to call `nsid`: an rpc grant
 *  for the method, written `rpc:<method>` or `rpc?lxm=<method>`, for `audience` or any audience;
 *  for any audience at all when `audience` is left out. */
export function holdsRpc(scope: string, nsid: string, audience?: string): boolean {
	return scope.split(' ').some((token) => {
		if (!token.startsWith('rpc:') && !token.startsWith('rpc?')) return false;
		const at = token.indexOf('?');
		const resource = token.slice('rpc'.length, at === -1 ? undefined : at);
		const params = new URLSearchParams(at === -1 ? '' : token.slice(at + 1));
		const methods = resource.startsWith(':')
			? [decodeURIComponent(resource.slice(1))]
			: params.getAll('lxm');
		const auds = params.getAll('aud');
		const forAudience =
			audience === undefined
				? auds.length > 0
				: auds.some((aud) => aud === '*' || aud.toLowerCase() === audience.toLowerCase());
		return methods.includes(nsid) && forAudience;
	});
}

// A PDS drops each parameter left at its default, as it hands an `include:` back expanded too: no
// `action` is all four, no `skey` any key, and no `authority` the signer's own, never a group's.
const DEFAULT_ACTIONS: readonly string[] = ['read', 'create', 'update', 'delete'];

/** A person's grants in a space type: those for any group, or also for `groupDid` when given. */
function personSpaceGrants(scope: string, spaceType: string, groupDid?: string) {
	return scope
		.split(' ')
		.filter((token) => token.startsWith(`space:${spaceType}?`) || token.startsWith('space:*?'))
		.map((token) => new URLSearchParams(token.slice(token.indexOf('?') + 1)))
		.filter((params) => {
			const authority = params.get('authority');
			const skey = params.get('skey') ?? '*';
			return (
				(authority === '*' || (groupDid !== undefined && authority === groupDid)) &&
				['self', '*'].includes(skey)
			);
		});
}

function actionsOf(params: URLSearchParams): readonly string[] {
	const actions = params.getAll('action');
	return actions.length > 0 ? actions : DEFAULT_ACTIONS;
}

/** Any group's meta space. A PDS without spaces drops a space grant it does not know, so this also
 *  says the person's PDS has spaces. */
export function holdsMetaRead(scope: string): boolean {
	return personSpaceGrants(scope, META_SPACE_TYPE).some((p) => actionsOf(p).includes('read'));
}

/** The person's own confirmation in a group's members space, in any group's when `groupDid` is
 *  left out. */
export function holdsConfirmationGrant(
	scope: string,
	action: 'create' | 'delete',
	groupDid?: string
): boolean {
	return personSpaceGrants(scope, MEMBERS_SPACE_TYPE, groupDid).some((p) => {
		const collections = p.getAll('collection');
		return (
			actionsOf(p).includes(action) &&
			(collections.includes('*') || collections.includes(GROUP_CONFIRMATION_COLLECTION))
		);
	});
}

/** Whether their PDS lists the members spaces they wrote in (`CONFIRMED_GROUPS_SCOPE`): a grant for
 *  any group's members space at any key that reads, all of it or their own. */
export function holdsConfirmedGroups(scope: string): boolean {
	return personSpaceGrants(scope, MEMBERS_SPACE_TYPE).some(
		(p) =>
			(p.get('skey') ?? '*') === '*' &&
			actionsOf(p).some((action) => action === 'read' || action === 'read_self')
	);
}

/** Whether the person's sign-in holds all a group page asks of it: the spec's set as a PDS hands it
 *  back expanded, or the same grants one by one, with "your groups" and their own request read
 *  back. Their PDS's list of the groups they confirmed in is left out, so a sign-in granted before
 *  it was asked is not sent back to their server for it: "Your groups" goes by the hosts' lists,
 *  and the next ask brings it. */
export function holdsParticipate(scope: string): boolean {
	return (
		holdsMetaRead(scope) &&
		holdsConfirmationGrant(scope, 'create') &&
		holdsConfirmationGrant(scope, 'delete') &&
		[
			REQUEST_JOIN_NSID,
			CANCEL_JOIN_REQUEST_NSID,
			LEAVE_GROUP_NSID,
			ACTOR_GROUPS_NSID,
			JOIN_REQUEST_NSID
		].every((nsid) => holdsRpc(scope, nsid))
	);
}

/** Whether the person's sign-in holds all that joining asks for (`JOIN_SCOPES`), what
 *  `holdsParticipate` leaves out too: a sign-in granted before some of it was asked is sent to their
 *  server for all of it when they next press Join, and joins with whatever it then holds. */
export function holdsJoin(scope: string): boolean {
	return holdsParticipate(scope) && holdsGuestGrant(scope) && holdsConfirmedGroups(scope);
}

const META_SELF = `space:${META_SPACE_TYPE}?authority=self&skey=self`;

/** A group session's read of the group's meta space, its own scope so that a member whose roles
 *  grant no writes keeps it. It names the space's key, which is always `self`: the host's approval
 *  page shows one row per space type, owner and key, and two rows for the one space, one with the
 *  key and one without, break it. */
export const GROUP_META_READ_SCOPE = `${META_SELF}&action=read`;

/** The meta-space grants in a granted scope, for the group's own meta space: the host gives back
 *  `authority=self` as the group's DID. */
function metaGrants(scope: string, groupDid: string): URLSearchParams[] {
	return scope
		.split(' ')
		.filter((token) => token.startsWith(`space:${META_SPACE_TYPE}?`))
		.map((token) => new URLSearchParams(token.slice(token.indexOf('?') + 1)))
		.filter((params) => {
			const authority = params.get('authority') ?? 'self';
			const skey = params.get('skey') ?? '*';
			return [groupDid, 'self', '*'].includes(authority) && ['self', '*'].includes(skey);
		});
}

/** No `create` needed: the host makes a group's about record and config with the group, and takes
 *  a put of a record that is there as its update. */
function writesMetaRecord(grants: URLSearchParams[], collection: string): boolean {
	return grants.some((grant) => {
		const collections = grant.getAll('collection');
		return (
			(collections.includes('*') || collections.includes(collection)) &&
			actionsOf(grant).includes('update')
		);
	});
}

/** Whether the granted scope lets the session change the group's settings: its about record (name,
 *  description, website and picture) and config (who may join), and the meta space's policy
 *  (whether it is public). The spec's admin set gives all three, as the host hands it back
 *  expanded. */
export function grantsSettings(scope: string, groupDid: string): boolean {
	const grants = metaGrants(scope, groupDid);
	return (
		writesMetaRecord(grants, GROUP_ABOUT_COLLECTION) &&
		writesMetaRecord(grants, GROUP_CONFIG_COLLECTION) &&
		grants.some((grant) => grant.getAll('manage').includes('update'))
	);
}

/** The calendar's permission set, the one a person's own sign-in asks for: making, changing and
 *  deleting events and RSVPs. A group host gives a group's session the parts of it the approving
 *  member's roles allow, so a role that may post events but not write RSVPs keeps the event writes,
 *  and hands them back as `repo:` grants, one for each collection, the set expanded. Nothing here
 *  writes an RSVP as a group. No set covers the meta read or image uploads, which stay scopes of
 *  their own. */
export const GROUP_CALENDAR_SET_SCOPE = 'include:community.lexicon.calendar.authFull';

const RECORD_WRITES = ['create', 'update', 'delete'] as const;

/** `repo:<collection>` or `repo?collection=…`, with the actions it names: all, when it names none.
 *  A token whose collection can't be decoded grants nothing. */
function repoGrants(scope: string): { collections: string[]; actions: string[] }[] {
	return scope
		.split(' ')
		.filter((token) => token.startsWith('repo:') || token.startsWith('repo?'))
		.flatMap((token) => {
			const at = token.indexOf('?');
			const resource = token.slice('repo'.length, at === -1 ? undefined : at);
			const params = new URLSearchParams(at === -1 ? '' : token.slice(at + 1));
			let collections: string[];
			try {
				collections = resource.startsWith(':')
					? [decodeURIComponent(resource.slice(1))]
					: params.getAll('collection');
			} catch {
				return [];
			}
			return [{ collections, actions: params.getAll('action') }];
		});
}

/** Whether `scope` lets a session make, change and delete records of `collection` in its repo. */
export function grantsRepoWrites(scope: string, collection: string): boolean {
	const grants = repoGrants(scope).filter(
		(grant) => grant.collections.includes('*') || grant.collections.includes(collection)
	);
	return RECORD_WRITES.every((action) =>
		grants.some((grant) => grant.actions.length === 0 || grant.actions.includes(action))
	);
}

/** A read of the group's members space, for its index of its spaces, the `org.atgrp.space` records
 *  there, to see which calendars it already has before turning members-only events on. Read only.
 *  A read of a space is of all of it, whatever collection the scope names, so it names none, and
 *  the host's approval page shows it as what it is: a read of the members space, the roster too.
 *  Keyed `self`, as every members-space scope here is, for the host's approval page. The host keeps
 *  it for a member whose roles read the members space, which every member's do, and gives a session
 *  a credential for that space only while its scope reads it. */
export const GROUP_SPACE_INDEX_SCOPE = `space:${MEMBERS_SPACE_TYPE}?authority=self&skey=${SPACE_SKEY}&action=read`;

/** Whether a granted scope reads the group's index of its spaces: a members-space read for the
 *  group and its key, whatever collection it names. */
export function grantsSpaceIndexRead(scope: string, groupDid: string): boolean {
	return scope
		.split(' ')
		.filter((token) => token.startsWith(`space:${MEMBERS_SPACE_TYPE}?`))
		.map((token) => new URLSearchParams(token.slice(token.indexOf('?') + 1)))
		.some((params) => {
			const authority = params.get('authority') ?? 'self';
			const skey = params.get('skey') ?? '*';
			return (
				[groupDid, 'self', '*'].includes(authority) &&
				[SPACE_SKEY, '*'].includes(skey) &&
				actionsOf(params).includes('read')
			);
		});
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

/** Changing the policy of the group's calendar space, as the group, so a role atmo makes may post
 *  members-only events there. Its own scope beside making it: the host keeps a scope only when the
 *  person's roles allow all of it, and only a member whose roles may configure the space may change
 *  its policy. */
export const GROUP_CALENDAR_POLICY_SCOPE = `${CALENDAR_ANY_KEY}&action=read&manage=update`;

/** The calendar-space grants in a granted scope, for the group's calendar spaces: at any key, or
 *  at one key, since the calendar used may be one another app made under a key of its own and a
 *  host may hand the keyless scope asked for back named to it. A grant for a key other than the
 *  calendar's is still refused by the host at each write, which this site then says. */
function calendarGrants(scope: string, groupDid: string): URLSearchParams[] {
	return scope
		.split(' ')
		.filter((token) => token.startsWith(`space:${CALENDAR_SPACE_TYPE}?`))
		.map((token) => new URLSearchParams(token.slice(token.indexOf('?') + 1)))
		.filter((params) => {
			const authority = params.get('authority') ?? 'self';
			const skey = params.get('skey') ?? '*';
			return [groupDid, 'self', '*'].includes(authority) && skey !== '';
		});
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
	const grants = calendarGrants(scope, groupDid);
	return {
		turnOnMembersOnly: grants.some((grant) => grant.getAll('manage').includes('create')),
		membersOnly: grants.some((grant) => {
			const collections = grant.getAll('collection');
			return (
				(collections.includes('*') || collections.includes(GROUP_EVENT_COLLECTION)) &&
				DEFAULT_ACTIONS.every((action) => actionsOf(grant).includes(action))
			);
		}),
		readSpaceIndex: grantsSpaceIndexRead(scope, groupDid)
	};
}

/** The spec's methods a group session calls for its join requests. */
export const LIST_JOIN_REQUESTS_NSID = 'org.atgrp.listJoinRequests';
export const DENY_JOIN_REQUEST_NSID = 'org.atgrp.denyJoinRequest';

/** The spec's admin set: what the members page does as the group, a membership's create (admit,
 *  with the join requests' two methods), update (change roles) and delete (remove), and the reads
 *  they need; and what the settings page writes, the about record and config in the meta space
 *  and that space's policy. The host keeps the parts of it the approving member's roles allow and
 *  hands them back as concrete scopes, so the granted scope says which of them the pages offer. It
 *  also grants what nothing here uses: the group's rules, invites, moderation and labels. */
export const GROUP_MANAGE_SET_SCOPE = 'include:org.atgrp.authManageAdmin';

/** The members-space grants in a granted scope for `collection` in the group's own members space,
 *  each as the actions it allows. */
function membersSpaceGrants(
	scope: string,
	groupDid: string,
	collection: string
): (readonly string[])[] {
	return scope
		.split(' ')
		.filter((token) => token.startsWith(`space:${MEMBERS_SPACE_TYPE}?`))
		.map((token) => new URLSearchParams(token.slice(token.indexOf('?') + 1)))
		.filter((params) => {
			const authority = params.get('authority') ?? 'self';
			const skey = params.get('skey') ?? '*';
			const collections = params.getAll('collection');
			return (
				[groupDid, 'self', '*'].includes(authority) &&
				['self', '*'].includes(skey) &&
				!params.has('manage') &&
				(collections.length === 0 || collections.includes('*') || collections.includes(collection))
			);
		})
		.map(actionsOf);
}

/** What the members page may do as the group, by the scope the host granted: admit or deny those
 *  asking to join, change a member's roles, and remove one. */
export function grantsRoster(scope: string, groupDid: string): MemberActions {
	const grants = membersSpaceGrants(scope, groupDid, GROUP_MEMBERSHIP_COLLECTION);
	const writes = (action: string) => grants.some((actions) => actions.includes(action));
	return {
		admit:
			writes('create') &&
			holdsRpc(scope, LIST_JOIN_REQUESTS_NSID) &&
			holdsRpc(scope, DENY_JOIN_REQUEST_NSID),
		assign: writes('update'),
		remove: writes('delete')
	};
}

export interface RoleAbilities {
	/** Make a role, as atmo makes "Event poster" the first time an admin gives it. */
	makeRole: boolean;
	/** Change the policy of the group's calendar, so a role atmo makes posts members-only events. */
	calendarPolicy: boolean;
}

export function grantsRoles(scope: string, groupDid: string): RoleAbilities {
	return {
		makeRole: membersSpaceGrants(scope, groupDid, GROUP_ROLE_COLLECTION).some((actions) =>
			actions.includes('create')
		),
		calendarPolicy: calendarGrants(scope, groupDid).some((grant) =>
			grant.getAll('manage').includes('update')
		)
	};
}

/** What the page offers someone who linked the group. */
export interface GroupAbilities extends MembersOnlyAbilities, MemberActions, RoleAbilities {
	/** Post, edit and delete the group's public events. */
	post: boolean;
	/** Change its name, description, website, picture, who may join and whether it is public. */
	settings: boolean;
}

export function groupAbilities(scope: string, groupDid: string): GroupAbilities {
	return {
		post: grantsRepoWrites(scope, GROUP_EVENT_COLLECTION),
		settings: grantsSettings(scope, groupDid),
		...grantsMembersOnly(scope, groupDid),
		...grantsRoster(scope, groupDid),
		...grantsRoles(scope, groupDid)
	};
}

/** A link is kept only while it does something here: posts events, public or members-only, turns
 *  members-only events on, manages members, or changes the group's settings. */
export function linkIsUseful(can: GroupAbilities): boolean {
	return can.post || can.membersOnly || can.turnOnMembersOnly || managesAny(can) || can.settings;
}
