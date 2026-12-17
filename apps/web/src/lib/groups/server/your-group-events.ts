// A member's own members-only events for Your events: those they have answered going or interested,
// in the calendar space of each group their own PDS lists among the calendar spaces they have
// written in. Use a single authorized Groups snapshot per group. A failed or slow group is left out independently of the others.

import { parseSpaceUri } from '@atmo-dev/contrail-groups/client';
import type { FlatEventRecord } from '#lib/contrail.js';
import type { CallerSession } from '#lib/private-events/server/caller.js';
import { groupIndex, readIndexedCalendar } from './projection';
import { RSVP_COLLECTION, type RsvpStatus } from '#lib/private-events/ids.js';
import { CALENDAR_SPACE_TYPE, calendarSpaceUri } from '../calendar';
import { GROUP_EVENT_COLLECTION, SELF_KEY } from '../ids';
import { indexedAnswers, indexedEvent } from './calendar-read';
import { groupPath } from './context';
import { resolveGroup } from './group';
import { groups } from './groups';
import { groupHostName } from './known-group';
import { within } from './limits';
import { errorKind } from './xrpc';

const ANSWERS: RsvpStatus[] = ['going', 'interested'];

export interface MyGroupEvent {
	event: FlatEventRecord;
	/** Its page under the group: `…/events/<key>` for the group's own, `…/events/<author>/<key>`
	 *  for one a member posted. */
	href: string;
	/** The group, by its public name, else its handle, else its DID. */
	group: { name: string };
}

/** The group and key of a calendar space, in either address form a PDS may list it in: the
 *  package's, or the earlier `at://{authority}/space/{type}/{key}`. */
function calendarOf(uri: string): { groupDid: string; key: string } | null {
	const space = parseSpaceUri(uri.replace(/^at:\/\/([^/]+)\/space\//, 'at:space/$1/'));
	return space?.type === CALENDAR_SPACE_TYPE ? { groupDid: space.authority, key: space.key } : null;
}

export interface MyGroupEvents {
	events: MyGroupEvent[];
	/** A group's calendar held more of their answers than are read, so one they are going to may be
	 *  missing. Not set for a group that could not be read, which is left out alone. */
	cutOff: boolean;
}

const NONE: MyGroupEvents = { events: [], cutOff: false };

async function inGroup(
	caller: CallerSession,
	groupDid: string,
	key: string
): Promise<MyGroupEvents> {
	if (key !== SELF_KEY) return NONE;
	const space = calendarSpaceUri(groupDid);
	const group = await resolveGroup(groupDid);
	// At a host this site does not ask, there is no event for anyone here, as on its page.
	const origin = group ? groups().allowedOrigin(group.pds) : null;
	if (!group || !origin) return NONE;

	/** Each with its page and the group's name. */
	const named = async (events: FlatEventRecord[]): Promise<MyGroupEvent[]> => {
		if (events.length === 0) return [];
		// Named as the rest of the site names a group: the handle came with its host, just looked up.
		const name = (await groupHostName(groupDid)) ?? group.handle ?? groupDid;
		return events.map((event) => ({
			event,
			// The DIDs as they are, as the group page links the same event.
			href: groupPath(
				groupDid,
				`events/${event.did === groupDid ? '' : `${event.did}/`}${encodeURIComponent(event.rkey)}`
			),
			group: { name }
		}));
	};
	const index = groupIndex(origin);

	const snapshot = await readIndexedCalendar(index, caller, groupDid, space, [
		{ collection: GROUP_EVENT_COLLECTION, pages: 10 },
		{ collection: RSVP_COLLECTION, did: caller.did, pages: 5 }
	]);
	if (!snapshot) return NONE;
	const [events, answers] = snapshot.lists;
	const latest = indexedAnswers(space, answers.records, groupDid);
	const show = events.records.flatMap((row) => {
		const event = indexedEvent(groupDid, row);
		const own = event && latest.get(event.uri)?.get(caller.did);
		return own && ANSWERS.includes(own.status) ? [event] : [];
	});
	const result = await named(show);
	const checked = await index.read({
		group: groupDid,
		userDid: caller.did,
		space,
		confirmRevision: snapshot.revision,
		upkeep: false
	});
	return checked.read ? { events: result, cutOff: !!(events.after || answers.after) } : NONE;
}

/** The members-only events they are going to or interested in, from the listed `spaces` that are
 *  groups' calendars. A group not read by `deadline` (ms since the epoch; Infinity waits for each)
 *  is left out, as is one whose read fails; `keepGoing` is handed each read still running then,
 *  which starts no more event reads.
 *  `cutOff` when a group read held more of their answers than are read. Never throws. */
export async function myGroupEvents(
	caller: CallerSession,
	spaces: string[],
	deadline: number,
	keepGoing: (reading: Promise<unknown>) => void = () => {}
): Promise<MyGroupEvents> {
	const groups = new Map<string, { groupDid: string; key: string }>();
	for (const uri of spaces) {
		const calendar = calendarOf(uri);
		if (calendar && calendar.groupDid !== caller.did)
			groups.set(`${calendar.groupDid} ${calendar.key}`, calendar);
	}
	if (groups.size === 0) return NONE;
	const found = await Promise.all(
		[...groups.values()].map(async ({ groupDid, key }) => {
			const reading = inGroup(caller, groupDid, key).catch((e): MyGroupEvents => {
				console.info(`[groups] a group's calendar unread for Your events: ${errorKind(e)}`);
				return NONE;
			});
			if (!Number.isFinite(deadline)) return reading;
			const events = await within(reading, deadline - Date.now(), () => 'late' as const);
			if (events !== 'late') return events;
			keepGoing(reading);
			console.info("[groups] a group's calendar too slow for Your events");
			return NONE;
		})
	);
	return {
		events: found.flatMap((group) => group.events),
		cutOff: found.some((group) => group.cutOff)
	};
}
