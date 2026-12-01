import { error } from '@sveltejs/kit';
import { groupAccess } from '#lib/groups/permissions-asked.js';
import {
	managesAny,
	memberActionsOf,
	MEMBERS_ONLY,
	menuRoles,
	type JoinRequestView
} from '#lib/groups/roster.js';
import { GROUP_UNCHECKED, groupView, requireGroupWriter } from '#lib/groups/server/context.js';
import { requireGroupsEnabled } from '#lib/groups/server/enabled.js';
import { listJoinRequests, readRoster } from '#lib/groups/server/roster.js';
import { errorKind } from '#lib/groups/server/xrpc.js';
import { callerSession } from '#lib/private-events/server/caller.js';
import { spacesServer } from '#lib/private-events/server/spaces-server.js';
import { isSpaceAccessDenied } from '#lib/spaces/server/space-credential.js';

/** Longer than any cursor the group host gives, which names a record by its URI. */
const CURSOR_MAX = 4096;

// Who is in the group, for its members, read with their own access, a page at a time. Someone who
// approved atmo at the group host also gets the waiting requests and the controls, as far as the
// scope the host granted reaches.
export async function load({ params, locals, url, setHeaders }) {
	requireGroupsEnabled();
	setHeaders({ 'cache-control': 'no-store' });
	const person = locals.did ? await callerSession(locals.session ?? null) : null;
	const group = await groupView(params.actor, locals.did, person);
	const base = {
		pageTitle: `Members - ${group.name}`,
		group: { did: group.did, name: group.name, hostSite: group.hostSite },
		you: locals.did
	};

	// Their own sign-in lacks the group permissions: say how to get them, or that their server has
	// no spaces.
	const access = group.askAccess && person ? groupAccess(url, person.did) : null;
	if (access) {
		const server = access === 'refused' ? spacesServer() : null;
		return { ...base, state: 'access' as const, access, spacesServer: server };
	}
	if (!person || !group.member || !group.hostOrigin) {
		if (group.personal && group.member === null) error(503, GROUP_UNCHECKED);
		return { ...base, state: 'hidden' as const, message: MEMBERS_ONLY };
	}

	const asked = url.searchParams.get('cursor');
	const cursor = asked && asked.length <= CURSOR_MAX ? asked : null;
	let roster;
	try {
		// Their own confirmation as the group read for them found it, or read with the rest.
		roster = await readRoster(
			person,
			{ did: group.did, origin: group.hostOrigin },
			group.confirmed ?? null,
			cursor
		);
	} catch (e) {
		if (isSpaceAccessDenied(e)) return { ...base, state: 'hidden' as const, message: MEMBERS_ONLY };
		console.error(`[groups] ${group.did}: the roster could not be read: ${errorKind(e)}`);
		error(503, GROUP_UNCHECKED);
	}

	const can = group.linked?.can;
	const manage = {
		admit: Boolean(can?.admit),
		assign: Boolean(can?.assign),
		remove: Boolean(can?.remove)
	};
	let requests: JoinRequestView[] | null = null;
	let moreRequests = false;
	if (manage.admit) {
		const writer = await requireGroupWriter(group.did, locals.did);
		const waiting = await listJoinRequests(writer).catch((e: unknown) => {
			console.warn(`[groups] ${group.did}: the join requests could not be listed: ${errorKind(e)}`);
			return null;
		});
		requests = waiting?.requests ?? null;
		moreRequests = waiting?.more ?? false;
	}
	// Someone whose roles may manage members, whose link can't, or who has none: approving at the
	// group host lets atmo do it for them. Their link, if any, was approved before atmo asked.
	const rolesManage = managesAny(memberActionsOf(roster.yours, roster.roleRecords));
	const approve =
		rolesManage && !managesAny(manage) && group.canAct && !group.unreachable && !group.hidden
			? group.linked || group.hasLink
				? ('again' as const)
				: ('first' as const)
			: null;
	// Only a member whose own confirmation was read is listed as one. Someone who may admit also
	// sees the rest, apart; nobody else sees them at all.
	const listed = roster.entries.filter((entry) => entry.confirmed === true);
	const unconfirmed = manage.admit
		? roster.entries.filter((entry) => entry.confirmed !== true)
		: [];
	// What the Roles menu gives and takes: "Event poster" before the group has it only for a link that
	// may make it and let it post members-only events.
	const assignable = manage.assign
		? menuRoles(roster.roles, Boolean(can?.makeRole && can.calendarPolicy))
		: [];
	return {
		...base,
		state: 'roster' as const,
		listed,
		unconfirmed,
		roles: roster.roles,
		assignable,
		yours: roster.yours,
		manage,
		/** The group host's cursor for the next page of members, and whether this is a later one. */
		next: roster.next,
		paged: cursor !== null,
		requests,
		/** The requests stopped at the most read for one view: older ones wait that are not shown. */
		moreRequests,
		approve
	};
}
