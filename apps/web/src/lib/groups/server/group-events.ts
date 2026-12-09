// A group's members-only events, written as the group into its calendar space at its group host,
// never into its public repo, so they never reach the index or a public URL. Turning them on uses
// a calendar space the group already has for its members, which another app may have made, or
// else makes one, under the policy in ./calendar-policy.ts, which also says which calendars atmo
// may use, and which of the group's roles may post there. The group's own records there are read
// and written with its session, as the package
// reads and writes an account's own records in spaces: no credential, and no MAC, since the host
// answering is the one that keeps them.
import * as v from '@atcute/lexicons/validations';
import {
	isGroupsError,
	isRefusal,
	parsePublishedPolicy,
	parseSpaceIndexEntry,
	type GroupRole,
	type GroupsError,
	type SpaceRecord
} from '@atmo-dev/groups';
import {
	membersSpaceUri,
	SPACE_INDEX_COLLECTION,
	SPACE_POLICY_COLLECTION
} from '@atmo-dev/groups/ids';
import { createSpaceRepo } from '@atmo-dev/groups/space';
import type { CallerSession } from '#lib/private-events/server/caller.js';
import { mainSchema as eventSchema } from '../../../lexicon-types/types/community/lexicon/calendar/event';
import {
	CALENDAR_SPACE_TYPE,
	calendarSkeyOf,
	calendarSpaceUri,
	membersOnlyEventUri
} from '../calendar';
import { GROUP_EVENT_COLLECTION, SELF_KEY } from '../ids';
import {
	chosenCalendar,
	forgetCalendar,
	rememberCalendar,
	rememberedCalendar
} from './calendar-choice';
import { calendarPolicy, policyFit, postingRolesOf } from './calendar-policy';
import { calendarPrivacy, type CalendarPrivacy } from './calendar-read';
import type { GroupWriter } from './context';
import { groups } from './groups';
import { personAt } from './host';
import { readRolesAsPerson, type PinnedGroup } from './person';
import { errorKind, isLinkBroken, isRecordNotFound, isRoleRefused, xrpc } from './xrpc';

const REFUSALS = {
	'not-an-event': 'That is not a valid event, so nothing was saved.',
	'has-image': 'A members-only event takes no image, so nothing was saved.',
	'no-calendar-space':
		"Members-only events aren't turned on for this group, so the event was not saved.",
	'calendar-space-readable':
		"This group's calendar can be read by more than its members, so the members-only event was not saved.",
	'calendar-space-unchecked':
		"The group's calendar couldn't be checked, so the members-only event was not saved. Try again shortly.",
	'calendar-space-unusable':
		"This group's calendar wasn't set up for atmo to post members-only events to, so the event was not saved.",
	'calendar-space-not-granted':
		'This group already has a calendar for its members, but its settings let no role post events to it from atmo, so atmo made no second one. An admin can allow it at the group host.',
	'calendar-space-public':
		"This group's calendar can be read by more than its members, so atmo won't use it for members-only events. Nothing was turned on.",
	'calendar-index-unread':
		"The group host didn't let atmo see which calendars this group already has, so atmo made none rather than risk a second one.",
	'calendar-index-not-granted':
		"What you approved at the group host doesn't yet let atmo see which calendars this group already has, so atmo made none rather than risk a second one. Approve posting once more, then turn them on again.",
	moved: 'This event is public, and a public event stays public. Nothing was saved.',
	'members-only':
		'This event is members-only, and a members-only event stays members-only. Nothing was saved.',
	'key-unchecked':
		"The group's calendar couldn't be checked for this event, so it was not saved. Try again shortly.",
	'key-not-granted':
		"What you approved at the group host doesn't let atmo read this group's members-only events, so it couldn't check this event's key, and the event was not saved. Approve posting once more, then save again.",
	'reserved-key': 'A members-only event cannot be saved under that key. Nothing was saved.'
} as const;

export type GroupEventRefusal = keyof typeof REFUSALS;

/** A write refused before it was sent, in words a page can show. */
export class GroupEventRefused extends Error {
	constructor(readonly reason: GroupEventRefusal) {
		super(REFUSALS[reason]);
		this.name = 'GroupEventRefused';
	}
}

/** The group's session as the package's client, reading at the host the link was approved at. */
const groupClient = (writer: GroupWriter) =>
	groups().group({ did: writer.did, handle: writer.handle }, { origin: writer.origin });

/** The group's own records in its spaces, through its session. */
const groupRepo = (writer: GroupWriter) =>
	createSpaceRepo({ did: writer.did, handle: writer.handle }, { context: 'group-session' });

/** A space the host says is not there. */
const isSpaceNotFound = (e: unknown) => isRefusal(e, 'space-not-found');

/** A listing's answer for a repo with no records there: the group host's, as for a group that
 *  never listed a space. */
const isNoRecords = (e: unknown) => isRefusal(e, 'record-not-found');

/** A refusal of the session's grant, or of the approving person's roles, for a space: the group
 *  host's `ScopeMissing`, `NotAuthorized` or `Forbidden`. */
const isNotGranted = (e: unknown): e is GroupsError =>
	isGroupsError(e) &&
	(e.kind === 'reauthorize' || e.kind === 'refused') &&
	e.reason === 'no-permission';

/** `ready` when members-only events can go in: the space is there and its policy, as the host keeps
 *  it, fits (./calendar-policy.ts). `unusable` for a private space whose policy does not, such as
 *  one made some other way. */
export type CalendarSpaceState = 'ready' | 'missing' | 'readable' | 'unusable' | 'unchecked';

export interface CalendarSpace {
	state: CalendarSpaceState;
	/** The roles whose grant in the policy lets a link post events as the group; empty unless
	 *  `ready`. */
	posters: string[];
	/** The calendar space checked. */
	space: string;
}

/** And whether the policy lets members read it, and no role write there, which a calendar must
 *  for atmo to use it. */
interface CheckedSpace extends CalendarSpace {
	membersRead: boolean;
}

const unread = (state: 'missing' | 'unchecked', space: string): CheckedSpace => ({
	state,
	posters: [],
	space,
	membersRead: false
});

/** Read as the group (`getSpacePolicy`, by the group host's own `com.atproto.space.getSpace`, which
 *  it serves a group's session as a PDS serves its account's). A refused or broken link throws, as
 *  any write would; an outage is `unchecked`. */
async function checkSpace(writer: GroupWriter, space: string): Promise<CheckedSpace> {
	let policy;
	try {
		policy = await groupClient(writer).getSpacePolicy(space);
	} catch (e) {
		if (isSpaceNotFound(e)) return unread('missing', space);
		if (isLinkBroken(e) || isRoleRefused(e)) throw e;
		console.error(`[groups] the calendar space could not be checked: ${errorKind(e)}`);
		return unread('unchecked', space);
	}
	const fit = policyFit(writer.did, space, policy);
	if (fit.state !== 'unusable' || fit.membersRead) return { ...fit, space };
	// `member` is the spec's convention, which a group may rename or delete: the role it gives
	// everyone who joins is the one its role record marks `default`.
	const defaults = await defaultRoles(writer);
	return { ...(defaults.length > 0 ? policyFit(writer.did, space, policy, defaults) : fit), space };
}

/** The group's roles, read as the group from its members space; none when the link may not read
 *  them, or they could not be read. */
async function groupRoles(writer: GroupWriter): Promise<GroupRole[]> {
	try {
		return await groupClient(writer).listRoles();
	} catch (e) {
		console.info(`[groups] the group's roles unread for its calendar: ${errorKind(e)}`);
		return [];
	}
}

/** The group's roles marked `default`. */
async function defaultRoles(writer: GroupWriter): Promise<string[]> {
	return (await groupRoles(writer)).filter((role) => role.default).map((role) => role.id);
}

const shown = ({ state, posters, space }: CheckedSpace): CalendarSpace => ({
	state,
	posters,
	space
});

/** The group's calendar space for members-only events, checked at the host: the one chosen when
 *  they were turned on, or `self`. One chosen that the host no longer has is forgotten, so turning
 *  them on again looks afresh. Nothing is made by looking. */
export async function readCalendarSpace(writer: GroupWriter): Promise<CalendarSpace> {
	const own = calendarSpaceUri(writer.did);
	const remembered = await rememberedCalendar(writer.did);
	const found = await checkSpace(writer, remembered ?? own);
	if (found.state !== 'missing' || !remembered) return shown(found);
	await forgetCalendar(writer.did);
	return remembered === own ? shown(found) : shown(await checkSpace(writer, own));
}

export async function calendarSpaceState(writer: GroupWriter): Promise<CalendarSpaceState> {
	return (await readCalendarSpace(writer)).state;
}

/** For a link approved before members-only events were on, which may not read the calendar: read
 *  with the person's own sign-in, at the group's host as pinned, as a member reads it. `ready` when
 *  the policy the host publishes there lets one of their roles post events there as the group, so
 *  approving the link again lets it post them too; `no-role` when it lets none, as for a role made
 *  after they were turned on. Null when it is not ready for them, or their roles could not be read.
 *  Throws when the calendar could not be read, as when it is not there or they may not read it. */
export async function membersOnlyOnApproval(
	caller: CallerSession,
	group: PinnedGroup
): Promise<'ready' | 'no-role' | null> {
	const space = await chosenCalendar(group.did);
	const [published, roles] = await Promise.all([
		personAt(caller).reader(group).get({
			space,
			repo: group.did,
			collection: SPACE_POLICY_COLLECTION,
			rkey: SELF_KEY
		}),
		readRolesAsPerson(caller, group).catch((e) => {
			console.info(`[groups] the person's roles unread for the calendar: ${errorKind(e)}`);
			return null;
		})
	]);
	const policy = published && parsePublishedPolicy(published.value);
	const fit = policy ? policyFit(group.did, space, policy) : null;
	if (fit?.state !== 'ready' || !roles) return null;
	return roles.some((role) => fit.posters.includes(role)) ? 'ready' : 'no-role';
}

/** How many of the group's calendar spaces turning members-only events on looks at, at most. */
export const MAX_CALENDAR_CANDIDATES = 20;

/** The group's calendar spaces its index lists, each with when it was listed: the spec's index, the
 *  `org.atgrp.space` records in its members space, which leaves out a space whose policy is
 *  `unlisted`. Read as the group first, whose scope reads it once approved for it, then with the
 *  person's own sign-in, which a member reads it with. Refused when neither may read it, saying so
 *  plainly when the link's scope is what lacks it (the group host's own `ScopeMissing`); an outage
 *  throws. */
async function indexedCalendars(
	writer: GroupWriter,
	person: CallerSession | null
): Promise<Map<string, string>> {
	const calendars = (entries: { space: string; createdAt: string }[]) => {
		const found = new Map<string, string>();
		for (const { space, createdAt } of entries) {
			if (calendarSkeyOf(space, writer.did) !== null && !found.has(space))
				found.set(space, createdAt);
		}
		return found;
	};
	// Whether the link's own scope lacks the read, which approving once more would fix.
	let notGranted: boolean;
	try {
		return calendars(await groupClient(writer).listSpaces());
	} catch (e) {
		if (isNoRecords(e)) return new Map();
		if (!isNotGranted(e) && !isRefusal(e)) throw e;
		notGranted = isGroupsError(e, 'reauthorize');
	}
	if (person) {
		try {
			const { records } = await personAt(person)
				.reader({ did: writer.did, origin: writer.origin })
				.list({
					space: membersSpaceUri(writer.did),
					repo: writer.did,
					collection: SPACE_INDEX_COLLECTION
				});
			return calendars(records.flatMap((record) => parseSpaceIndexEntry(record.value) ?? []));
		} catch (e) {
			if (isNoRecords(e)) return new Map();
			if (!isNotGranted(e) && !isRefusal(e)) throw e;
		}
	}
	throw new GroupEventRefused(notGranted ? 'calendar-index-not-granted' : 'calendar-index-unread');
}

/** `self` first, then the oldest listed: the one this site would have made, else the first made. */
function candidates(groupDid: string, indexed: Map<string, string>): string[] {
	const own = calendarSpaceUri(groupDid);
	const time = (space: string) => Date.parse(indexed.get(space) ?? '') || Number.POSITIVE_INFINITY;
	const others = [...indexed.keys()]
		.filter((space) => space !== own)
		.sort((a, b) => time(a) - time(b) || (a < b ? -1 : a > b ? 1 : 0));
	return [own, ...others].slice(0, MAX_CALENDAR_CANDIDATES);
}

/** Turns members-only events on: with a calendar space the group already has, private, that its
 *  members read and some role may post events to as the group (`self` first, else the oldest the
 *  group's index lists); or else with one made here, keyed `self`. The one used is remembered for
 *  every later read and write. A calendar its members read whose policy lets no role post is not
 *  passed over for a second one: it is remembered, so the page says so, and this is refused. A
 *  public calendar, or one members cannot read, is no calendar for members-only events, and is
 *  left as it is; when the group's `self` calendar is public, so that none can be made, this is
 *  refused. Never changes a policy, and never deletes a space: one made here lets `admin`, and each
 *  role then able to post the group's public events, post there; a role made later is not added.
 *  `person`, the one turning them on, reads the index with their own sign-in when the link may
 *  not. A `self` space already there is taken as made, so turning them on again finishes what
 *  stopped partway; this is refused, and nothing remembered, unless it is then ready.
 *
 *  The calendar already chosen is kept while it is still ready, whatever else the group has made
 *  since: the group's members-only events and their RSVPs are there, and choosing another would
 *  leave them behind. It is chosen again only once it is gone or no longer ready. */
export async function turnOnMembersOnly(
	writer: GroupWriter,
	person: CallerSession | null = null
): Promise<CalendarSpace> {
	const remembered = await rememberedCalendar(writer.did);
	if (remembered) {
		const kept = await checkSpace(writer, remembered);
		if (kept.state === 'unchecked') throw new GroupEventRefused('calendar-space-unchecked');
		if (kept.state === 'ready') return shown(kept);
	}
	const indexed = await indexedCalendars(writer, person);
	const checked: CheckedSpace[] = [];
	for (const space of candidates(writer.did, indexed)) {
		const found = await checkSpace(writer, space);
		if (found.state === 'unchecked') throw new GroupEventRefused('calendar-space-unchecked');
		if (found.state !== 'missing') checked.push(found);
	}
	const usable = checked.find((found) => found.state === 'ready');
	if (usable) {
		await rememberCalendar(writer.did, usable.space);
		return shown(usable);
	}
	const ungranted = checked.find((found) => found.state === 'unusable' && found.membersRead);
	if (ungranted) {
		await rememberCalendar(writer.did, ungranted.space);
		throw new GroupEventRefused('calendar-space-not-granted');
	}
	const own = calendarSpaceUri(writer.did);
	// A `self` calendar anyone may read is one atmo would have to post into, since it cannot make
	// another under that key: members-only events never go into a public space, so nothing is
	// turned on, and nothing is remembered.
	if (checked.some((found) => found.space === own && found.state === 'readable')) {
		throw new GroupEventRefused('calendar-space-public');
	}
	// The roles that may post the group's public events may post its members-only ones too. Unread,
	// the space is made for admins alone.
	const policy = calendarPolicy(postingRolesOf(await groupRoles(writer)));
	try {
		await groupClient(writer).createSpace(CALENDAR_SPACE_TYPE, policy, { key: SELF_KEY });
	} catch (e) {
		if (!isRefusal(e, 'already-exists')) throw e;
	}
	const made = await checkSpace(writer, own);
	if (made.state === 'readable') throw new GroupEventRefused('calendar-space-public');
	// One already there that members may not use, or one not seen since: nothing is on yet.
	if (made.state !== 'ready') throw new GroupEventRefused(SPACE_REFUSALS[made.state]);
	await rememberCalendar(writer.did, own);
	return shown(made);
}

const RESERVED_RKEY = 'self';

const SPACE_REFUSALS = {
	missing: 'no-calendar-space',
	readable: 'calendar-space-readable',
	unusable: 'calendar-space-unusable',
	unchecked: 'calendar-space-unchecked'
} as const;

/** Whether the group's public repo has an event under `rkey`: one there stays there, since a put
 *  into the space would only copy it. */
async function isPublic(writer: GroupWriter, rkey: string): Promise<boolean> {
	try {
		await xrpc(writer.handle, 'com.atproto.repo.getRecord', {
			query: { repo: writer.did, collection: GROUP_EVENT_COLLECTION, rkey }
		});
		return true;
	} catch (e) {
		if (isRecordNotFound(e)) return false;
		if (isLinkBroken(e) || isRoleRefused(e)) throw e;
		console.error(`[groups] a members-only event's key could not be checked: ${errorKind(e)}`);
		throw new GroupEventRefused('calendar-space-unchecked');
	}
}

/** Into the calendar space, never the public repo, and nothing to the index. A write into a space
 *  that was never made would succeed anyway, so each one checks the space first. */
export async function putMembersOnlyEvent(
	writer: GroupWriter,
	input: { rkey: string; record: Record<string, unknown> }
): Promise<{ uri: string; cid: string }> {
	// `self` is the key private events give the one event in a space of their own; a group event
	// under it would read there as someone's private event.
	if (input.rkey === RESERVED_RKEY) throw new GroupEventRefused('reserved-key');
	const record: Record<string, unknown> = { ...input.record, $type: GROUP_EVENT_COLLECTION };
	// A space record is not validated at all.
	if (!v.safeParse(eventSchema, record).ok) throw new GroupEventRefused('not-an-event');
	// A blob is public wherever its record is.
	if (Array.isArray(record.media) ? record.media.length > 0 : record.media !== undefined) {
		throw new GroupEventRefused('has-image');
	}
	const { state, space } = await readCalendarSpace(writer);
	if (state !== 'ready') throw new GroupEventRefused(SPACE_REFUSALS[state]);
	if (await isPublic(writer, input.rkey)) throw new GroupEventRefused('moved');

	const { cid } = await groupRepo(writer).put(space, GROUP_EVENT_COLLECTION, input.rkey, record);
	return { uri: membersOnlyEventUri(writer.did, input.rkey, space), cid };
}

/** Before a public save: refused when the calendar space already has a members-only event under
 *  `rkey`, which stays members-only, so no public copy is made under its key. A group with no
 *  calendar space has none to find, nor has a link that may not read one before any is chosen.
 *  Fails closed otherwise: once a calendar is chosen, a link that may not read it may not save. */
export async function refuseMembersOnlyKey(writer: GroupWriter, rkey: string): Promise<void> {
	const remembered = await rememberedCalendar(writer.did);
	let found: SpaceRecord | null;
	try {
		found = await groupRepo(writer).get(
			remembered ?? calendarSpaceUri(writer.did),
			GROUP_EVENT_COLLECTION,
			rkey
		);
	} catch (e) {
		if (isSpaceNotFound(e)) return;
		if (isNotGranted(e)) {
			if (!remembered) return;
			throw new GroupEventRefused('key-not-granted');
		}
		if (isLinkBroken(e)) throw e;
		console.error(`[groups] a public event's key could not be checked: ${errorKind(e)}`);
		throw new GroupEventRefused('key-unchecked');
	}
	if (found) throw new GroupEventRefused('members-only');
}

/** The host answers the same for an event already gone. Members' RSVPs to it stay in their own
 *  repos, answering nothing. */
export async function deleteMembersOnlyEvent(writer: GroupWriter, rkey: string): Promise<void> {
	await groupRepo(writer).delete(await chosenCalendar(writer.did), GROUP_EVENT_COLLECTION, rkey);
}

/** A members-only event as stored, read as the group, for its edit page; null when it is not
 *  there, or the host does not let the link read the space. */
export async function readMembersOnlyEventAsGroup(
	writer: GroupWriter,
	rkey: string
): Promise<SpaceRecord | null> {
	try {
		return await groupRepo(writer).get(
			await chosenCalendar(writer.did),
			GROUP_EVENT_COLLECTION,
			rkey
		);
	} catch (e) {
		if (isNotGranted(e) || isSpaceNotFound(e)) return null;
		throw e;
	}
}

/** Whether the group's calendar is still for its members alone, read as the group, for a page that
 *  shows one of its events as members-only: the policy the host publishes in the space as the
 *  group's own record. `unknown`, never a throw, when it could not be read. */
export async function calendarPrivacyAsGroup(writer: GroupWriter): Promise<CalendarPrivacy> {
	try {
		const space = await chosenCalendar(writer.did);
		const published = await groupRepo(writer).get(space, SPACE_POLICY_COLLECTION, SELF_KEY);
		return calendarPrivacy(published?.value ?? null);
	} catch (e) {
		console.info(`[groups] a calendar's policy unread: ${errorKind(e)}`);
		return 'unknown';
	}
}
