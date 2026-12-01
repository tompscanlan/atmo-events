// A member's own members-only events for Your events: those they have answered going or interested,
// in the calendar space of each group their own PDS lists among the calendar spaces they have
// written in. Each is read with their own access, so the group host still decides; one they were
// taken out of, or that is gone, is left out. Each group is read on its own, and one that fails or
// is slow is left out alone. Nothing here is kept, and nothing reaches the index.
import type { FlatEventRecord } from '#lib/contrail.js';
import type { CallerSession } from '#lib/private-events/server/caller.js';
import { verifiedHandle } from '#lib/private-events/server/people.js';
import { RSVP_COLLECTION } from '#lib/private-events/ids.js';
import type { SpaceHosts } from '#lib/spaces/server/space-credential.js';
import { credentialSpaceReader, type SpaceListReader } from '#lib/spaces/server/space-read.js';
import { errorKind } from '#lib/spaces/server/xrpc.js';
import { CALENDAR_SPACE_TYPE, calendarSkeyOf, membersOnlyEventUri } from '../calendar';
import { readMembersOnlyEvent } from './calendar-read';
import { chosenCalendar } from './calendar-choice';
import { groupHostName } from './known-group';
import { personSpaces } from './person';

/** Their own RSVPs a group's calendar is read for, at most: one page. */
const RSVP_LIMIT = 100;
const ANSWERS = [`${RSVP_COLLECTION}#going`, `${RSVP_COLLECTION}#interested`];

export interface MyGroupEvent {
	event: FlatEventRecord;
	/** Its page under the group. */
	href: string;
	/** The group, by its public name, else its handle, else its DID. */
	group: { name: string };
}

/** The group and key of a calendar space, in either address form a PDS may list it in. */
function calendarOf(uri: string): { groupDid: string; key: string } | null {
	const match =
		/^at:space\/([^/]+)\/([^/]+)\/([^/]+)$/.exec(uri) ??
		/^at:\/\/([^/]+)\/space\/([^/]+)\/([^/]+)$/.exec(uri);
	if (!match || match[2] !== CALENDAR_SPACE_TYPE) return null;
	return { groupDid: match[1], key: match[3] };
}

/** The group's public name where atmo has one, else its handle, else its DID, as the rest of the
 *  site names a group. The handle came with the group's host, looked up for the reads before this,
 *  and is still held, so no other server is asked. */
async function groupName(groupDid: string): Promise<string> {
	return (await groupHostName(groupDid)) ?? (await verifiedHandle(groupDid)) ?? groupDid;
}

/** Theirs in one group's calendar, the one the group uses, as the event's own page reads it. */
async function inGroup(
	caller: CallerSession,
	reader: SpaceListReader,
	groupDid: string,
	key: string
): Promise<MyGroupEvent[]> {
	const space = await chosenCalendar(groupDid);
	if (calendarSkeyOf(space, groupDid) !== key) return [];
	// A member taken out is refused their credential here, and this throws.
	const answered = await reader.list({
		space,
		repo: caller.did,
		collection: RSVP_COLLECTION,
		limit: RSVP_LIMIT
	});
	const keys = answered
		.filter(({ rkey, value }) => {
			const subject = value.subject as { uri?: unknown } | undefined;
			return (
				ANSWERS.includes(String(value.status)) &&
				subject?.uri === membersOnlyEventUri(groupDid, rkey, space)
			);
		})
		.map(({ rkey }) => rkey);
	if (keys.length === 0) return [];
	const [events, name] = await Promise.all([
		Promise.all(
			keys.map((rkey) =>
				readMembersOnlyEvent(reader, groupDid, rkey, space).catch((e) => {
					console.info(`[groups] a members-only event unread for Your events: ${errorKind(e)}`);
					return null;
				})
			)
		),
		groupName(groupDid)
	]);
	return events
		.filter((event): event is FlatEventRecord => event !== null)
		.map((event) => ({
			event,
			href: `/groups/${encodeURIComponent(groupDid)}/events/${encodeURIComponent(event.rkey)}`,
			group: { name }
		}));
}

/** The members-only events they are going to or interested in, from the listed `spaces` that are
 *  groups' calendars. A group not read by `deadline` (ms since the epoch; Infinity waits for each)
 *  is left out, as is one
 *  whose read fails; `keepGoing` is handed each read still running then. Never throws. */
export async function myGroupEvents(
	caller: CallerSession,
	spaces: string[],
	deadline: number,
	keepGoing: (reading: Promise<unknown>) => void = () => {},
	hosts: SpaceHosts = personSpaces(caller.did)
): Promise<MyGroupEvent[]> {
	const groups = new Map<string, { groupDid: string; key: string }>();
	for (const uri of spaces) {
		const calendar = calendarOf(uri);
		if (calendar && calendar.groupDid !== caller.did)
			groups.set(`${calendar.groupDid} ${calendar.key}`, calendar);
	}
	if (groups.size === 0) return [];
	// One for every group, so reads of a space share its credential.
	const reader = credentialSpaceReader(caller, hosts);
	const found = await Promise.all(
		[...groups.values()].map(async ({ groupDid, key }) => {
			const reading = inGroup(caller, reader, groupDid, key).catch((e): MyGroupEvent[] => {
				console.info(`[groups] a group's calendar unread for Your events: ${errorKind(e)}`);
				return [];
			});
			if (!Number.isFinite(deadline)) return reading;
			let timer: ReturnType<typeof setTimeout> | undefined;
			const late = new Promise<'late'>((resolve) => {
				timer = setTimeout(() => resolve('late'), Math.max(0, deadline - Date.now()));
			});
			try {
				const events = await Promise.race([reading, late]);
				if (events !== 'late') return events;
				keepGoing(reading);
				console.info("[groups] a group's calendar too slow for Your events");
				return [];
			} finally {
				clearTimeout(timer);
			}
		})
	);
	return found.flat();
}
