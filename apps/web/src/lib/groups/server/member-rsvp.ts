// A member's view of a members-only event, and their RSVP to it: a community.lexicon.calendar.rsvp
// written with their own session into their repo in the group's calendar space, as a guest answers
// a private event, never into their public repo, which would publish the event's address and who
// is going. The server picks the space, the key (the member's own answer's, as atmo.garden may have
// given it one, else the event's) and the subject (the event's URI and CID, read with the member's
// own access, which also proves the host lets them see it).
import { isGroupsError, isRefusal } from '@atmo-dev/groups';
import { createSpaceRepo } from '@atmo-dev/groups/space';
import type { FlatEventRecord } from '#lib/contrail.js';
import type { CallerSession } from '#lib/private-events/server/caller.js';
import { RSVP_COLLECTION, type RsvpStatus } from '#lib/private-events/ids.js';
import { holdsGuestGrant } from '#lib/private-events/scopes.js';
import { calendarSpaceUri, membersOnlyEventUri } from '../calendar';
import {
	isKeptOut,
	isUngranted,
	readCalendarPrivacy,
	readMembersOnlyEvent,
	readOwnAnswers,
	readOwnRsvp,
	type CalendarPrivacy
} from './calendar-read';
import { resolveGroup } from './group';
import { allowedHostOrigin } from './host-api';
import { personAt } from './host';
import type { PinnedGroup } from './person';
import { errorKind } from './xrpc';

const REFUSALS = {
	'no-grant':
		"atmo doesn't have your permission to RSVP to members-only events yet, so nothing changed.",
	'no-event': "This event isn't there for you anymore, so nothing was saved.",
	changed: 'This event changed since you opened it. Reload to see the latest, then RSVP again.',
	unchecked: "Your RSVP couldn't be saved just now. Try again shortly.",
	refused: "Your server didn't take the change, so nothing changed."
} as const;

/** In words a page can show; a server's own message is never kept. */
export class RsvpRefused extends Error {
	constructor(readonly reason: keyof typeof REFUSALS) {
		super(REFUSALS[reason]);
		this.name = 'RsvpRefused';
	}
}

/** The group at its host, when that is a group host this site asks; null at any other, where it
 *  has no event for anyone here. */
export async function pinnedGroup(groupDid: string): Promise<PinnedGroup | null> {
	const group = await resolveGroup(groupDid);
	const origin = group ? allowedHostOrigin(group.pds) : null;
	return origin ? { did: groupDid, origin } : null;
}

export interface MembersOnlyEventPage {
	event: FlatEventRecord;
	viewerStatus: RsvpStatus | null;
	/** Whether its calendar is still for members alone, as read now. */
	privacy: CalendarPrivacy;
}

/** Null when the member may not see it, or it is not there, alike. Only their own RSVP is read: each
 *  member's sits in their own repo. */
export async function readMembersOnlyEventPage(
	caller: CallerSession,
	group: PinnedGroup,
	rkey: string
): Promise<MembersOnlyEventPage | null> {
	const reader = personAt(caller).reader(group);
	const space = calendarSpaceUri(group.did);
	const event = await readMembersOnlyEvent(reader, group.did, rkey, space);
	if (!event) return null;
	const [viewerStatus, privacy] = await Promise.all([
		readOwnRsvp(reader, group.did, caller.did, rkey, space),
		readCalendarPrivacy(reader, group.did, space)
	]);
	return { event, viewerStatus, privacy };
}

/** `cid` is the event's as the page showed it, so no one answers a version they never saw. */
export async function putMembersOnlyRsvp(
	caller: CallerSession,
	groupDid: string,
	input: { rkey: string; status: RsvpStatus; cid: string | null }
): Promise<void> {
	if (!holdsGuestGrant(caller.scope)) throw new RsvpRefused('no-grant');
	const group = await pinnedGroup(groupDid).catch((e) => {
		console.error(`[groups] the group unread for an RSVP: ${errorKind(e)}`);
		throw new RsvpRefused('unchecked');
	});
	const space = calendarSpaceUri(groupDid);
	// At a host this site does not ask: there is no event there for it to answer.
	if (!group) throw new RsvpRefused('no-event');
	const reader = personAt(caller).reader(group);
	const event = await readMembersOnlyEvent(reader, groupDid, input.rkey, space).catch((e) => {
		if (isUngranted(e)) throw new RsvpRefused('no-grant');
		if (isGroupsError(e, 'not-a-group-host')) throw new RsvpRefused('no-event');
		console.error(`[groups] a members-only event unread for an RSVP: ${errorKind(e)}`);
		throw new RsvpRefused('unchecked');
	});
	if (!event?.cid) throw new RsvpRefused('no-event');
	if (input.cid !== event.cid) throw new RsvpRefused('changed');
	// Their answer already there, which another app may have keyed its own way: changed in place, so
	// they keep one answer, which both apps read as theirs.
	const answers = await readOwnAnswers(reader, groupDid, caller.did, space).catch((e) => {
		if (isUngranted(e)) throw new RsvpRefused('no-grant');
		console.error(`[groups] a member's answers unread for an RSVP: ${errorKind(e)}`);
		throw new RsvpRefused('unchecked');
	});
	const key = answers.get(input.rkey)?.[0]?.key ?? input.rkey;
	try {
		await createSpaceRepo(caller).put(space, RSVP_COLLECTION, key, {
			$type: RSVP_COLLECTION,
			status: `${RSVP_COLLECTION}#${input.status}`,
			subject: { uri: membersOnlyEventUri(groupDid, input.rkey, space), cid: event.cid },
			createdAt: new Date().toISOString()
		});
	} catch (e) {
		console.error(`[groups] a members-only RSVP not saved: ${errorKind(e)}`);
		throw new RsvpRefused('refused');
	}
}

/** Takes back every answer of theirs to the event, whichever app wrote it, so none is left to read
 *  as theirs; with none found, the one under the event's key, as atmo writes it. */
export async function deleteMembersOnlyRsvp(
	caller: CallerSession,
	groupDid: string,
	rkey: string
): Promise<void> {
	if (!holdsGuestGrant(caller.scope)) throw new RsvpRefused('no-grant');
	const group = await pinnedGroup(groupDid).catch((e) => {
		console.error(`[groups] the group unread to take back an RSVP: ${errorKind(e)}`);
		throw new RsvpRefused('unchecked');
	});
	// At a host this site does not ask: nothing of theirs was written there from here.
	if (!group) return;
	const space = calendarSpaceUri(groupDid);
	const answers = await readOwnAnswers(personAt(caller).reader(group), groupDid, caller.did, space)
		.then((found) => found.get(rkey) ?? [])
		.catch((e) => {
			if (isUngranted(e)) throw new RsvpRefused('no-grant');
			// Taken out of the group, or it is gone: their own repo still takes the delete.
			if (isKeptOut(e)) return [];
			console.error(`[groups] a member's answers unread to take one back: ${errorKind(e)}`);
			throw new RsvpRefused('unchecked');
		});
	const keys = answers.length > 0 ? answers.map((answer) => answer.key) : [rkey];
	for (const key of keys) {
		try {
			await createSpaceRepo(caller).delete(space, RSVP_COLLECTION, key);
		} catch (e) {
			if (isRefusal(e, 'record-not-found')) continue;
			console.error(`[groups] a members-only RSVP not deleted: ${errorKind(e)}`);
			throw new RsvpRefused('refused');
		}
	}
}
