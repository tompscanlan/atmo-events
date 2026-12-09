// A member's own members-only events for Your events: those they have answered going or interested,
// in the calendar space of each group their own PDS lists among the calendar spaces they have
// written in. Each is read with their own access at the group's host, so the host still decides;
// one they were taken out of, or that is gone, is left out. Each group is read on its own, and one
// that fails or is slow is left out alone. Nothing here is kept, and nothing reaches the index.
import { isRefusal, type SpaceReader } from '@atmo-dev/groups';
import type { FlatEventRecord } from '#lib/contrail.js';
import type { CallerSession } from '#lib/private-events/server/caller.js';
import { RSVP_COLLECTION } from '#lib/private-events/ids.js';
import { CALENDAR_SPACE_TYPE, calendarSkeyOf, membersOnlyEventUri } from '../calendar';
import { readMembersOnlyEvent } from './calendar-read';
import { chosenCalendar } from './calendar-choice';
import { resolveGroup } from './group';
import { allowedHostOrigin } from './host-api';
import { personAt } from './host';
import { groupHostName } from './known-group';
import { errorKind } from './xrpc';

/** Their own RSVPs a group's calendar is read for, at most. */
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

/** The member's own answers in the calendar: none when their repo holds nothing there, which a
 *  host may say as "not found". */
async function ownAnswers(reader: SpaceReader, space: string, memberDid: string) {
	try {
		const { records } = await reader.list({
			space,
			repo: memberDid,
			collection: RSVP_COLLECTION,
			max: RSVP_LIMIT
		});
		return records;
	} catch (e) {
		if (isRefusal(e, 'record-not-found')) return [];
		throw e;
	}
}

/** Theirs in one group's calendar, the one the group uses, as the event's own page reads it. */
async function inGroup(
	caller: CallerSession,
	groupDid: string,
	key: string
): Promise<MyGroupEvent[]> {
	const [space, group] = await Promise.all([chosenCalendar(groupDid), resolveGroup(groupDid)]);
	if (calendarSkeyOf(space, groupDid) !== key) return [];
	// At a host this site does not ask, there is no event for anyone here, as on its page.
	const origin = group ? allowedHostOrigin(group.pds) : null;
	if (!group || !origin) return [];
	// One for the group, so its reads share one credential. A member taken out is refused it
	// here, and this throws.
	const reader = personAt(caller).reader({ did: groupDid, origin });
	const keys = (await ownAnswers(reader, space, caller.did))
		.filter(({ rkey, value }) => {
			const subject = value.subject as { uri?: unknown } | undefined;
			return (
				ANSWERS.includes(String(value.status)) &&
				subject?.uri === membersOnlyEventUri(groupDid, rkey, space)
			);
		})
		.map(({ rkey }) => rkey);
	if (keys.length === 0) return [];
	const [events, publicName] = await Promise.all([
		Promise.all(
			keys.map((rkey) =>
				readMembersOnlyEvent(reader, groupDid, rkey, space).catch((e) => {
					console.info(`[groups] a members-only event unread for Your events: ${errorKind(e)}`);
					return null;
				})
			)
		),
		groupHostName(groupDid)
	]);
	// Named as the rest of the site names a group: the handle came with its host, just looked up.
	const name = publicName ?? group.handle ?? groupDid;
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
 *  is left out, as is one whose read fails; `keepGoing` is handed each read still running then.
 *  Never throws. */
export async function myGroupEvents(
	caller: CallerSession,
	spaces: string[],
	deadline: number,
	keepGoing: (reading: Promise<unknown>) => void = () => {}
): Promise<MyGroupEvent[]> {
	const groups = new Map<string, { groupDid: string; key: string }>();
	for (const uri of spaces) {
		const calendar = calendarOf(uri);
		if (calendar && calendar.groupDid !== caller.did)
			groups.set(`${calendar.groupDid} ${calendar.key}`, calendar);
	}
	if (groups.size === 0) return [];
	const found = await Promise.all(
		[...groups.values()].map(async ({ groupDid, key }) => {
			const reading = inGroup(caller, groupDid, key).catch((e): MyGroupEvent[] => {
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
