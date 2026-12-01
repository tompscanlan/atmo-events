// Who is in a group, as its members space keeps it: one `org.atgrp.membership` per member, in the
// group's repo, keyed by the member's DID and holding `{roles, createdAt}`, and the group's
// `org.atgrp.role` records, keyed by role ID. Values and pure functions only, so the members page
// can import them.
import {
	ADMIN_ROLE,
	EVENT_POSTER_ROLE,
	GROUP_EVENT_COLLECTION,
	GROUP_MEMBERSHIP_COLLECTION,
	GROUP_ROLE_COLLECTION,
	MEMBER_ROLE,
	MEMBERS_SPACE_TYPE
} from './ids';

export interface RosterRole {
	id: string;
	/** The role record's `displayName`, or its ID when it has none, as the spec defaults it. */
	name: string;
}

export interface RosterEntry {
	did: string;
	/** Verified both ways, or null. */
	handle: string | null;
	/** Every role the membership names, known here or not. */
	roles: string[];
	createdAt: string | null;
	/** Whether the member's own confirmation is in their repo; null when it was not read. */
	confirmed: boolean | null;
}

/** Only a member reads who else is in a group. */
export const MEMBERS_ONLY = 'Only members can see who is in this group.';

export interface JoinRequestView {
	did: string;
	handle: string | null;
	message: string | null;
	createdAt: string;
}

/** A membership's roles, each once, in the order written; null for a record without a list. */
export function membershipRoles(value: unknown): string[] | null {
	const roles = (value as { roles?: unknown } | null)?.roles;
	if (!Array.isArray(roles)) return null;
	return [...new Set(roles.filter((role): role is string => typeof role === 'string' && !!role))];
}

export function isAdmin(roles: readonly string[]): boolean {
	return roles.includes(ADMIN_ROLE);
}

/** The roles after giving a member `role`, or taking it from them: `member` first and always, as
 *  the group host requires, and every other role kept as it was. */
export function rolesWith(roles: readonly string[], role: string, holds: boolean): string[] {
	const others = roles.filter((held) => held !== MEMBER_ROLE && held !== role);
	return [MEMBER_ROLE, ...others, ...(holds && role !== MEMBER_ROLE ? [role] : [])];
}

/** The role record atmo makes for "Event poster": it lets its holders post, edit and delete the
 *  group's public events as the group, as the host's `repo:` permission reads; posting members-only
 *  events takes a grant in the calendar's own policy too. */
export const EVENT_POSTER_RECORD = {
	$type: GROUP_ROLE_COLLECTION,
	displayName: 'Event poster',
	permissions: [`repo:${GROUP_EVENT_COLLECTION}`]
};

/** The roles the Roles menu gives and takes, `member` aside, which everyone holds: admin, then
 *  Event poster, offered before the group has it when atmo may make it, then the group's others. */
export function menuRoles(roles: readonly RosterRole[], makePoster: boolean): RosterRole[] {
	const find = (id: string) => roles.find((role) => role.id === id);
	const poster =
		find(EVENT_POSTER_ROLE) ??
		(makePoster ? { id: EVENT_POSTER_ROLE, name: EVENT_POSTER_RECORD.displayName } : null);
	const others = roles.filter(
		(role) => ![MEMBER_ROLE, ADMIN_ROLE, EVENT_POSTER_ROLE].includes(role.id)
	);
	return [find(ADMIN_ROLE), poster, ...others].filter((role): role is RosterRole => Boolean(role));
}

/** A membership as the spec has it: no `member` field, since its key names the member. */
export function membershipRecord(
	roles: readonly string[],
	createdAt: string
): Record<string, unknown> {
	return { $type: GROUP_MEMBERSHIP_COLLECTION, roles: [...roles], createdAt };
}

/** The roles someone admitted on request gets, as the group host gives them on an open join: each
 *  role whose record is marked `default`, in the order listed, or `member` when none is; and
 *  `member` first whenever it is not among them, since everyone in a group holds it. */
export function defaultRoles(records: readonly { rkey: string; value: unknown }[]): string[] {
	const marked = records
		.filter(({ value }) => (value as { default?: unknown } | null)?.default === true)
		.map(({ rkey }) => rkey);
	const roles = [...new Set(marked)];
	return roles.includes(MEMBER_ROLE) ? roles : [MEMBER_ROLE, ...roles];
}

export function roleOf(value: unknown, id: string): RosterRole {
	const displayName = (value as { displayName?: unknown } | null)?.displayName;
	const name = typeof displayName === 'string' ? displayName.trim() : '';
	return { id, name: name || id };
}

/** The roles a member holds beyond `member`, by name, for a badge each. */
export function shownRoles(entry: Pick<RosterEntry, 'roles'>, roles: readonly RosterRole[]) {
	return entry.roles
		.filter((role) => role !== MEMBER_ROLE)
		.map((id) => roles.find((role) => role.id === id) ?? { id, name: id });
}

/** What managing members takes, by the group host's names: `admit` (a membership's create),
 *  `role.assign` (its update) and `eject` (its delete). */
export interface MemberActions {
	admit: boolean;
	assign: boolean;
	remove: boolean;
}

const MEMBERSHIP_WRITES = { create: 'admit', update: 'assign', delete: 'remove' } as const;

/** The spec's sets that write memberships, as the group host reads a role's permissions: the
 *  admin and members sets every membership write, the moderation set its delete. */
const SET_ACTIONS: Record<string, readonly (keyof MemberActions)[]> = {
	'org.atgrp.authManageAdmin': ['admit', 'assign', 'remove'],
	'org.atgrp.authManageMembers': ['admit', 'assign', 'remove'],
	'org.atgrp.authModerate': ['remove']
};

/** What holders of `roles` may do to memberships by the group-wide permissions the group's role
 *  records give them, read as the group host reads them: one of the spec's sets above, or a space
 *  permission for the members space, or every space, naming memberships or every collection.
 *  A space's policy may grant more there, which this does not read. */
export function memberActionsOf(
	roles: readonly string[],
	records: readonly { rkey: string; value: unknown }[]
): MemberActions {
	const can: MemberActions = { admit: false, assign: false, remove: false };
	const permissions = records
		.filter(({ rkey }) => roles.includes(rkey))
		.flatMap(({ value }) => {
			const listed = (value as { permissions?: unknown } | null)?.permissions;
			return Array.isArray(listed) ? listed.filter((p): p is string => typeof p === 'string') : [];
		});
	for (const permission of permissions) {
		const at = permission.indexOf('?');
		const resource = at === -1 ? permission : permission.slice(0, at);
		const params = new URLSearchParams(at === -1 ? '' : permission.slice(at + 1));
		if (resource.startsWith('include:')) {
			for (const action of SET_ACTIONS[resource.slice('include:'.length)] ?? []) {
				can[action] = true;
			}
			continue;
		}
		if (resource !== `space:${MEMBERS_SPACE_TYPE}` && resource !== 'space:*') continue;
		if (params.has('manage')) continue;
		const collections = params.getAll('collection');
		if (
			collections.length > 0 &&
			!collections.includes('*') &&
			!collections.includes(GROUP_MEMBERSHIP_COLLECTION)
		) {
			continue;
		}
		const actions = params.getAll('action');
		for (const [write, action] of Object.entries(MEMBERSHIP_WRITES)) {
			if (actions.length === 0 || actions.includes(write)) can[action] = true;
		}
	}
	return can;
}

export const managesAny = (can: MemberActions): boolean => can.admit || can.assign || can.remove;
