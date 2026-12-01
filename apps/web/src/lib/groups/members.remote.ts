// A person's own membership: join, ask to join, cancel the request, leave. Each goes to the group's
// own host as the person (./server/host.ts). And an admin's acts on the members page: approve or
// deny a request, give a member a role or take it, and remove one, each as the group
// through the session they approved, at the host it was approved at (./server/roster.ts).
import { error } from '@sveltejs/kit';
import { command, getRequestEvent } from '$app/server';
import * as v from 'valibot';
import { callerSession, type CallerSession } from '#lib/private-events/server/caller.js';
import { JOIN_MESSAGE_MAX } from './fields';
import { EVENT_POSTER_ROLE } from './ids';
import {
	confirmMembership,
	forgetCancelledRequest,
	forgetJoinRequest,
	rememberJoinRequest,
	writeConfirmation
} from './server/confirmation';
import { GROUP_NOT_FOUND, requireGroupWriter, type GroupWriter } from './server/context';
import { readyEventPoster } from './server/event-poster';
import { requireGroupsEnabled } from './server/enabled';
import { resolveGroup } from './server/group';
import {
	cancelJoinRequest,
	GroupActionRefused,
	leaveGroup,
	OwnServerFailed,
	requestJoin,
	type GroupActionRefusal,
	type GroupAt
} from './server/host';
import { allowedHostOrigin, NotAGroupHost } from './server/host-api';
import { isMemberAsPerson, isPermissionRefusal, personReader } from './server/person';
import {
	admitMember,
	denyJoinRequest,
	removeMember,
	RosterRefused,
	setMemberRole,
	type RosterRefusal
} from './server/roster';
import { errorKind, isLinkBroken, isRoleRefused, XrpcError } from './server/xrpc';

const didSchema = v.pipe(v.string(), v.regex(/^did:[a-z]+:[a-zA-Z0-9._:%-]{1,2048}$/));

/** What the page shows for each refusal, with its status. */
const REFUSED: Record<GroupActionRefusal, [403 | 404 | 409, string]> = {
	'join-closed': [409, 'This group takes members by invitation only.'],
	'group-not-found': [404, GROUP_NOT_FOUND],
	'last-admin': [
		409,
		"You're the group's only admin, so you can't leave it. Make someone else an admin first."
	],
	'no-permission': [
		403,
		'Your server did not vouch for you to the group host. Allow atmo to act for you in groups first.'
	]
};

async function person(): Promise<CallerSession> {
	requireGroupsEnabled();
	const caller = await callerSession(getRequestEvent().locals.session ?? null);
	if (!caller) error(401, 'Sign in first.');
	return caller;
}

/** An account whose server is no group host: it may declare itself a group, but there is no group
 *  there to join or leave. */
const NOT_A_GROUP_HOST =
	'This account is not at a group host, so it cannot be joined or left here.';

/** A refusal by the group's host that this site has no words of its own for. */
const HOST_REFUSED = "The group's host refused, so nothing changed.";

const isNamedRefusal = (e: unknown): e is XrpcError =>
	e instanceof XrpcError &&
	e.nsid.startsWith('org.atgrp.') &&
	e.status >= 400 &&
	e.status < 500 &&
	e.error !== null;

/** The person and the group, for an act in a group at a group host this site asks: at any other,
 *  a blocked one among them, nothing is done, their own confirmation included, and it is the same
 *  404 as a group they may not see. */
async function personIn(groupDid: string): Promise<{ caller: CallerSession; group: GroupAt }> {
	const caller = await person();
	const group = await resolveGroup(groupDid);
	if (!group || !allowedHostOrigin(group.pds)) error(404, GROUP_NOT_FOUND);
	return { caller, group };
}

/** A refusal the host gave, in words the page shows, or in plain words for one this site does not
 *  know; a server that is no group host a 404 that says so; a failure of the
 *  person's own server or session a 502 that names it; any other failure a 502 that says nothing
 *  of what the host answered. */
async function atGroupsHost<T>(groupDid: string, run: () => Promise<T>): Promise<T> {
	try {
		return await run();
	} catch (e) {
		if (e instanceof GroupActionRefused) error(...REFUSED[e.reason]);
		if (isPermissionRefusal(e)) error(...REFUSED['no-permission']);
		if (e instanceof NotAGroupHost) {
			console.error(`[groups] ${groupDid}: not asked as a group host: ${e.message}`);
			error(404, NOT_A_GROUP_HOST);
		}
		// A refusal of one of the group's own methods by name, which a host may make in words of
		// its own: not an outage, and not the person's own server.
		if (isNamedRefusal(e)) {
			console.warn(`[groups] ${groupDid}: the group's host refused: ${e.error}`);
			error(409, HOST_REFUSED);
		}
		if (e instanceof OwnServerFailed) {
			console.error(`[groups] ${groupDid}: a member's own server failed: ${errorKind(e.cause)}`);
			error(502, 'Your own server did not answer for you. Try again shortly, or sign in again.');
		}
		console.error(
			`[groups] ${groupDid}: a member's call to the group host failed: ${errorKind(e)}`
		);
		error(502, 'The group host could not be reached. Try again shortly.');
	}
}

/** `joined` for a group open to all, with their confirmation written, since joining is their
 *  act; `pending` for one whose admins decide, with the request noted here, so the first visit
 *  after they are admitted writes it. */
export const joinGroup = command(
	v.object({
		groupDid: didSchema,
		message: v.optional(v.pipe(v.string(), v.maxLength(JOIN_MESSAGE_MAX)))
	}),
	async ({ groupDid, message }) => {
		const { caller, group } = await personIn(groupDid);
		const outcome = await atGroupsHost(groupDid, () =>
			requestJoin(caller, group, message?.trim() || null)
		);
		if (outcome === 'joined') await confirmMembership(caller, groupDid);
		else {
			await rememberJoinRequest(caller.did, groupDid).catch((e) => {
				console.warn(`[groups] ${caller.did}'s request to ${groupDid} was not noted:`, e);
			});
		}
		return { outcome };
	}
);

/** `cancelled`; or, for a request the host no longer had waiting, what became of it: `admitted`,
 *  with nothing written to their account, since their last press was to cancel: the page offers
 *  to save it; `not-waiting`, not a member, so turned down or withdrawn elsewhere, which the host does
 *  not tell apart; `unknown` when their membership could not be read. */
export const cancelJoin = command(v.object({ groupDid: didSchema }), async ({ groupDid }) => {
	const { caller, group } = await personIn(groupDid);
	const cancelled = await atGroupsHost(groupDid, () => cancelJoinRequest(caller, group));
	if (cancelled === 'not-waiting') {
		const member = await isMemberAsPerson(personReader(caller), groupDid, caller.did).catch((e) => {
			console.warn(`[groups] ${groupDid}: ${caller.did}'s membership unread: ${errorKind(e)}`);
			return null;
		});
		await forgetCancelledRequest(caller.did, groupDid);
		if (member) return { ok: true, outcome: 'admitted' as const };
		return {
			ok: true,
			outcome: member === false ? ('not-waiting' as const) : ('unknown' as const)
		};
	}
	await forgetCancelledRequest(caller.did, groupDid);
	return { ok: true, outcome: 'cancelled' as const };
});

export const leave = command(v.object({ groupDid: didSchema }), async ({ groupDid }) => {
	const { caller, group } = await personIn(groupDid);
	await atGroupsHost(groupDid, () => leaveGroup(caller, group));
	await forgetJoinRequest(caller.did, groupDid);
	return { ok: true };
});

const NOT_A_MEMBER = 'The group host does not count you a member of this group.';

/** A member's own confirmation, for one who joined some other way than here: only once the host's
 *  records say they are a member, since a write the host would not count still lands in their
 *  own repo. */
export const confirmMember = command(v.object({ groupDid: didSchema }), async ({ groupDid }) => {
	const { caller } = await personIn(groupDid);
	const member = await atGroupsHost(groupDid, () =>
		isMemberAsPerson(personReader(caller), groupDid, caller.did)
	);
	if (!member) error(409, NOT_A_MEMBER);
	// Written through their own server, so a failure there is named as theirs, not the host's.
	const written = await atGroupsHost(groupDid, () =>
		writeConfirmation(caller, groupDid).catch((e) => {
			throw new OwnServerFailed(e);
		})
	);
	if (written === 'skipped') error(...REFUSED['no-permission']);
	return { ok: true };
});

/** What the members page shows for each refusal, with its status. */
const ROSTER_REFUSED: Record<RosterRefusal, [400 | 403 | 409, string]> = {
	'last-admin': [
		409,
		'That would leave the group with no admin. Make someone else an admin first.'
	],
	'not-assignable': [403, "Your role in this group doesn't let you give or take that role."],
	'scope-not-held': [403, "Your role in this group doesn't hold what that role would give."],
	'member-role': [
		400,
		'Everyone in a group keeps the member role. To put someone out, remove them.'
	],
	'no-request': [
		409,
		'They are no longer asking to join: they withdrew, or someone else decided already.'
	],
	'already-member': [409, 'They are a member already.'],
	'not-member': [409, 'They are no longer a member.'],
	'calendar-unchecked': [
		409,
		"The group's calendar couldn't be checked, so nothing changed. Try again shortly."
	]
};

const NO_ROLE = 'Your role in this group no longer allows that.';
const RELINK =
	"Your approval at the group host stopped working. Approve again from the group's page.";

/** The caller's own link to the group, or the same 404 as any group they may not see. */
function linked(groupDid: string): Promise<GroupWriter> {
	requireGroupsEnabled();
	return requireGroupWriter(groupDid, getRequestEvent().locals.did);
}

/** A write as the group: its refusals in words, a role that no longer allows it or a broken link
 *  as a 403, and any other failure a 502. */
async function asGroup(groupDid: string, run: () => Promise<void>): Promise<{ ok: true }> {
	try {
		await run();
		return { ok: true };
	} catch (e) {
		if (e instanceof RosterRefused) error(...ROSTER_REFUSED[e.reason]);
		if (isRoleRefused(e)) error(403, NO_ROLE);
		if (isLinkBroken(e)) error(403, RELINK);
		console.error(
			`[groups] ${groupDid}: an admin's call to the group host failed: ${errorKind(e)}`
		);
		error(502, 'The group host could not be reached. Try again shortly.');
	}
}

const memberSchema = v.object({ groupDid: didSchema, did: didSchema });

/** Admits someone waiting to join, with the roles the group gives everyone admitted on request. */
export const approveRequest = command(memberSchema, async ({ groupDid, did }) => {
	const writer = await linked(groupDid);
	return asGroup(groupDid, () => admitMember(writer, did));
});

export const denyRequest = command(memberSchema, async ({ groupDid, did }) => {
	const writer = await linked(groupDid);
	return asGroup(groupDid, () => denyJoinRequest(writer, did));
});

/** A role's ID, as the group host takes one: label syntax, and a record key. */
const roleSchema = v.pipe(v.string(), v.regex(/^[a-z][a-z0-9-]{0,63}$/));

/** Gives a member a role, or takes it from them; any other role they hold stays. "Event poster" is
 *  made first, the first time it is given, and let post members-only events. */
export const changeRole = command(
	v.object({ groupDid: didSchema, did: didSchema, role: roleSchema, holds: v.boolean() }),
	async ({ groupDid, did, role, holds }) => {
		const writer = await linked(groupDid);
		return asGroup(groupDid, async () => {
			if (role === EVENT_POSTER_ROLE && holds) await readyEventPoster(writer);
			await setMemberRole(writer, did, role, holds);
		});
	}
);

export const removeFromGroup = command(memberSchema, async ({ groupDid, did }) => {
	const writer = await linked(groupDid);
	return asGroup(groupDid, () => removeMember(writer, did));
});
