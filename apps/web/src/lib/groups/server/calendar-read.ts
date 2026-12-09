// A group's members-only events, read from its calendar space: with a member's own access, which
// the group host gives only to the group's roles, so the host decides who sees them; or as the
// group, through a link that may post them, whose own records they are. The space may be one
// another app made and writes to as well, so only the group's own records of the event collection
// that are valid events are shown. Nothing is kept between requests, and the index never learns of
// one. Each log names an operation, never a person or an event.
import * as v from '@atcute/lexicons/validations';
import {
	isGroupsError,
	parsePublishedPolicy,
	type RefusalReason,
	type SpaceReader,
	type SpaceRecord
} from '@atmo-dev/groups';
import { SPACE_POLICY_COLLECTION } from '@atmo-dev/groups/ids';
import { createSpaceRepo } from '@atmo-dev/groups/space';
import type { FlatEventRecord } from '#lib/contrail.js';
import { RSVP_COLLECTION, RSVP_STATUSES, type RsvpStatus } from '#lib/private-events/ids.js';
import type { CallerSession } from '#lib/private-events/server/caller.js';
import { mainSchema as eventSchema } from '../../../lexicon-types/types/community/lexicon/calendar/event';
import { eventCalendarSpace, membersOnlyEventUri } from '../calendar';
import { GROUP_EVENT_COLLECTION, SELF_KEY } from '../ids';
import { chosenCalendar } from './calendar-choice';
import type { GroupWriter } from './context';
import { personAt } from './host';
import { isPermissionRefusal, type PinnedGroup } from './person';
import { errorKind } from './xrpc';

/** A refusal by the reader's own server of what their sign-in grants this site, or by the group
 *  host of what a link's approval grants: theirs to allow, never a sign they are not a member.
 *  Thrown, not read as none. */
export const isUngranted = isPermissionRefusal;

/** The host keeps the reader out, the space is not there (which the host answers alike), or the
 *  group is switched off or taken down: no events for this reader, not an outage. */
const KEPT_OUT: RefusalReason[] = [
	'no-permission',
	'space-not-found',
	'space-deleted',
	'deactivated'
];

function isKeptOut(e: unknown): boolean {
	return (
		isGroupsError(e, 'refused') &&
		e.reason !== undefined &&
		KEPT_OUT.includes(e.reason) &&
		!isUngranted(e)
	);
}

/** Whether the calendar space is still for its members alone, as its authority publishes its
 *  policy in it (the group's `com.atproto.space.policy/self`), read at the time its events are
 *  shown. `public` for a policy that lets anyone read it, or one of a kind this site does not
 *  read, which may; `unknown` when it could not be read. Only `private` is shown as members-only. */
export type CalendarPrivacy = 'private' | 'public' | 'unknown';

export function calendarPrivacy(published: Record<string, unknown> | null): CalendarPrivacy {
	if (!published) return 'unknown';
	const policy = parsePublishedPolicy(published);
	return policy && !policy.publicRead ? 'private' : 'public';
}

/** The calendar space's privacy, read with `reader`; `unknown`, never a throw, when it could not
 *  be. */
export async function readCalendarPrivacy(
	reader: SpaceReader,
	groupDid: string,
	space: string
): Promise<CalendarPrivacy> {
	try {
		const published = await reader.get({
			space,
			repo: groupDid,
			collection: SPACE_POLICY_COLLECTION,
			rkey: SELF_KEY
		});
		return calendarPrivacy(published?.value ?? null);
	} catch (e) {
		console.info(`[groups] a calendar's policy unread: ${errorKind(e)}`);
		return 'unknown';
	}
}

/** A link that would load an outside image by itself, as the kit takes one named so. */
function isEventImage(link: unknown): boolean {
	return (link as { name?: unknown } | null)?.name === 'Event Image';
}

/** The event's address: in the calendar space its URI names, which a read checks; else `self`. */
function eventUri(groupDid: string, record: SpaceRecord): string {
	const space = eventCalendarSpace(groupDid, record.uri) ?? undefined;
	return membersOnlyEventUri(groupDid, record.rkey, space);
}

/** Whether the record is a valid event with a start, which every page needs. Another app writing
 *  to the same calendar may have written anything. */
function isEvent(value: Record<string, unknown>): boolean {
	return typeof value.startsAt === 'string' && v.safeParse(eventSchema, value).ok;
}

/** As the event components take it: the record, its address beside it. No picture of any kind: a
 *  page would load it from wherever it points, telling a third party someone is reading it. Null for
 *  what isn't an event, and with no start. */
export function membersOnlyEvent(groupDid: string, record: SpaceRecord): FlatEventRecord | null {
	if (record.collection !== GROUP_EVENT_COLLECTION) return null;
	const value = { ...record.value };
	delete value.media;
	delete value.poster;
	if (Array.isArray(value.uris)) value.uris = value.uris.filter((link) => !isEventImage(link));
	if (!isEvent(value)) return null;
	return {
		...(value as unknown as FlatEventRecord),
		cid: record.cid,
		did: groupDid,
		rkey: record.rkey,
		uri: eventUri(groupDid, record)
	};
}

/** For the edit page: whole, as stored, since the editor saves what it loads, and a field left out
 *  would go. Null for what isn't an event, as the event's own page has it. */
export function storedMembersOnlyEvent(
	groupDid: string,
	record: SpaceRecord
): FlatEventRecord | null {
	if (!membersOnlyEvent(groupDid, record)) return null;
	return {
		...(record.value as unknown as FlatEventRecord),
		cid: record.cid,
		did: groupDid,
		rkey: record.rkey,
		uri: eventUri(groupDid, record)
	};
}

/** How many of the calendar space's records a list reads, at most. */
export const MEMBERS_ONLY_LIST_LIMIT = 500;

export interface MembersOnlyList {
	events: FlatEventRecord[];
	/** It stopped at `MEMBERS_ONLY_LIST_LIMIT` records with more to read, in whatever order the host
	 *  lists them, so an upcoming event may be missing. */
	cutOff: boolean;
	/** Whether the space is still for members alone, read beside the events. */
	privacy: CalendarPrivacy;
}

/** The group's records of the event collection in the space, and its published policy there: with
 *  a member's own access, each record checked against its CID, at the group's host as already
 *  checked; or as the group, its own records through its session. */
function calendarReads(holder: GroupWriter | CallerSession, group: PinnedGroup, space: string) {
	if ('scope' in holder) {
		const reader = personAt(holder).reader(group);
		return {
			list: () =>
				reader.list({
					space,
					repo: group.did,
					collection: GROUP_EVENT_COLLECTION,
					max: MEMBERS_ONLY_LIST_LIMIT
				}),
			privacy: () => readCalendarPrivacy(reader, group.did, space)
		};
	}
	const repo = createSpaceRepo(holder, { context: 'group-session' });
	return {
		list: () => repo.list(space, GROUP_EVENT_COLLECTION, { max: MEMBERS_ONLY_LIST_LIMIT }),
		privacy: () =>
			repo.get(space, SPACE_POLICY_COLLECTION, SELF_KEY).then(
				(published) => calendarPrivacy(published?.value ?? null),
				(e) => {
					console.info(`[groups] a calendar's policy unread: ${errorKind(e)}`);
					return 'unknown' as const;
				}
			)
	};
}

/** The group's events in its calendar space, up to a limit. Null when the holder may not read the
 *  space, or it is not there: the host answers both alike. A refusal of what the holder's sign-in
 *  grants throws (`isUngranted`), and so does any other failure, so "could not read" never passes
 *  for "none". */
export async function listMembersOnlyEvents(
	holder: GroupWriter | CallerSession,
	group: PinnedGroup
): Promise<MembersOnlyList | null> {
	const space = await chosenCalendar(group.did);
	const reads = calendarReads(holder, group, space);
	// Never a throw: `unknown` when it could not be read.
	const privacy = reads.privacy();
	try {
		const { records, cutOff } = await reads.list();
		const events = records.flatMap((record) => membersOnlyEvent(group.did, record) ?? []);
		return { events, cutOff, privacy: await privacy };
	} catch (e) {
		// The group has written nothing there yet.
		if (isGroupsError(e, 'refused') && e.reason === 'record-not-found') {
			return { events: [], cutOff: false, privacy: await privacy };
		}
		if (isKeptOut(e)) return null;
		throw e;
	}
}

/** Null for an event that is not there and for a reader kept out alike, so a page cannot tell one
 *  from the other. Any other failure throws. */
export async function readMembersOnlyEvent(
	reader: SpaceReader,
	groupDid: string,
	rkey: string,
	space: string
): Promise<FlatEventRecord | null> {
	try {
		const found = await reader.get({
			space,
			repo: groupDid,
			collection: GROUP_EVENT_COLLECTION,
			rkey
		});
		return found ? membersOnlyEvent(groupDid, found) : null;
	} catch (e) {
		if (isKeptOut(e)) return null;
		throw e;
	}
}

/** The member's own RSVP to the event, in their repo in the calendar space, under the event's key;
 *  null when there is none, it answers another event, or it could not be read. */
export async function readOwnRsvp(
	reader: SpaceReader,
	groupDid: string,
	memberDid: string,
	rkey: string,
	space: string
): Promise<RsvpStatus | null> {
	const found = await reader
		.get({ space, repo: memberDid, collection: RSVP_COLLECTION, rkey })
		.catch((e) => {
			if (!isKeptOut(e)) console.info(`[groups] an RSVP unread: ${errorKind(e)}`);
			return null;
		});
	const value = found?.value as { status?: unknown; subject?: { uri?: unknown } } | undefined;
	if (!value || value.subject?.uri !== membersOnlyEventUri(groupDid, rkey, space)) return null;
	return RSVP_STATUSES.find((s) => value.status === `${RSVP_COLLECTION}#${s}`) ?? null;
}

/** Not over yet, soonest first. */
export function upcoming(events: FlatEventRecord[], now = Date.now()): FlatEventRecord[] {
	return events
		.filter((event) => Date.parse(event.endsAt ?? event.startsAt) >= now)
		.sort((a, b) => Date.parse(a.startsAt) - Date.parse(b.startsAt));
}
