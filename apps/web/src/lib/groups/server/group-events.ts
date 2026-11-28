// A group's members-only events, written as the group into its calendar space at its group host,
// never into its public repo, so they never reach the index or a public URL. Turning them on uses
// a calendar space the group already has for its members, which another app may have made, or
// else makes one, under a policy that lets the group's roles read it and no one else; writing one
// there as the group takes a grant in that space's own policy, since the group host counts a
// role record's `space:` permissions there only for labels (Policy::writes and label_writes in its
// rbac.rs), though the spec counts them too. A space made here grants that to `admin` and to each
// role whose own record lets it post the group's public events.
import * as v from '@atcute/lexicons/validations';
import {
	didSpaceHosts,
	exchangeSpaceCredential,
	fetchWithCredential,
	isSpaceAccessDenied,
	type SpaceCredential,
	type SpaceHolder,
	type SpaceHosts
} from '#lib/spaces/server/space-credential.js';
import {
	credentialSpaceReader,
	type SpaceReader,
	type SpaceRecord
} from '#lib/spaces/server/space-read.js';
import { mainSchema as eventSchema } from '../../../lexicon-types/types/community/lexicon/calendar/event';
import {
	CALENDAR_SPACE_TYPE,
	calendarSkeyOf,
	calendarSpaceUri,
	membersOnlyEventUri
} from '../calendar';
import {
	ADMIN_ROLE,
	GROUP_EVENT_COLLECTION,
	GROUP_POLICY_TYPE,
	GROUP_SPACE_INDEX_COLLECTION,
	MEMBER_ROLE,
	membersSpaceUri,
	SPACE_POLICY_COLLECTION,
	SPACE_POLICY_RKEY,
	SPACE_SKEY
} from '../ids';
import {
	chosenCalendar,
	forgetCalendar,
	rememberCalendar,
	rememberedCalendar
} from './calendar-choice';
import { readCalendarPrivacy, type CalendarPrivacy } from './calendar-read';
import type { GroupWriter } from './context';
import { readRolesAsPerson } from './person';
import {
	answerError,
	errorKind,
	isLinkBroken,
	isRecordNotFound,
	isRoleRefused,
	readXrpc,
	xrpc,
	XrpcError
} from './xrpc';
import { grantsRepoWrites } from '../scopes';

/** Writing the group's events in its calendar space, as the group. */
const EVENT_WRITE_GRANT = [`space:${CALENDAR_SPACE_TYPE}?collection=${GROUP_EVENT_COLLECTION}`];

/** The calendar space's policy: private; admins write its events as the group; members read it.
 *  No role has `write`, which says only who is in the space's writer set, whose own records sync
 *  to every reader: a member's RSVP goes into their own repo in the space through their own PDS,
 *  and is read back from there, so it needs no `write`, and with it every member's RSVPs would
 *  reach every other member. Writing as the group takes only `permissions`. Admins read it too:
 *  the group host puts `member` on every membership, but the spec gives a group's creator only
 *  `admin`, and a person may grant only the `read` they hold there. */
export const CALENDAR_POLICY = {
	$type: GROUP_POLICY_TYPE,
	publicRead: false,
	grants: [
		{ role: ADMIN_ROLE, read: true, permissions: EVENT_WRITE_GRANT },
		{ role: MEMBER_ROLE, read: true }
	]
};

/** The policy a calendar space is made with: `CALENDAR_POLICY`, and the same event writes for each
 *  of `posters`, the group's other roles that may post its public events, so their holders may post
 *  members-only ones too. They read it as members do, by `member`: no grant here adds a reader. */
function calendarPolicy(posters: readonly string[]) {
	const [admin, member] = CALENDAR_POLICY.grants;
	const others = [...new Set(posters)].filter(
		(role) => role !== ADMIN_ROLE && role !== MEMBER_ROLE
	);
	return {
		...CALENDAR_POLICY,
		grants: [admin, ...others.map((role) => ({ role, permissions: EVENT_WRITE_GRANT })), member]
	};
}

/** Of the group's role records, those whose own permissions write its public events as the group
 *  (`repo:` naming events or every collection, with every write): never `admin`, already granted,
 *  nor `member` or a role marked `default`, which every member holds. A role whose record has only
 *  `space:` permissions posts no public events, so is not one. */
function postingRolesOf(roles: readonly ListedRecord[]): string[] {
	return roles
		.filter(({ rkey, value }) => {
			if (rkey === ADMIN_ROLE || rkey === MEMBER_ROLE || value.default === true) return false;
			const permissions = Array.isArray(value.permissions) ? value.permissions : [];
			const held = permissions.filter((p): p is string => typeof p === 'string').join(' ');
			return grantsRepoWrites(held, GROUP_EVENT_COLLECTION);
		})
		.map(({ rkey }) => rkey);
}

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

// Not the spec's, which names no errors for com.atproto.space.*: the group host's, as the reference
// PDS also says it, and private events read it.
function isSpaceNotFound(e: unknown): boolean {
	return e instanceof XrpcError && e.error === 'SpaceNotFound';
}

const isSpaceNotFoundReason = (reason: string) => reason.endsWith('SpaceNotFound');

/** `ready` when members-only events can go in: the space is there and its policy, as the host keeps
 *  it, does not let anyone read it, lets members read it, lets no role write there and lets some
 *  role post its events as the group. `unusable` for a private space whose policy does not, such
 *  as one made some other way. */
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

interface PolicyGrant {
	role?: unknown;
	read?: unknown;
	write?: unknown;
	permissions?: unknown;
}

const EVENT_WRITES = ['create', 'update', 'delete'];

/** Whether a permission in the policy of the space keyed `skey` lets its holder write events there
 *  as the group, as the host reads one there: a `space:` scope for that type or any, the group or
 *  any authority (none is the group's own), that key or any (none is any), events or every
 *  collection, and every write (none named is all of them). */
function postsEvents(permission: string, groupDid: string, skey: string): boolean {
	if (!permission.startsWith('space:')) return false;
	const at = permission.indexOf('?');
	const kind = permission.slice('space:'.length, at === -1 ? undefined : at);
	const params = new URLSearchParams(at === -1 ? '' : permission.slice(at + 1));
	const collections = params.getAll('collection');
	const actions = params.getAll('action');
	return (
		[CALENDAR_SPACE_TYPE, '*'].includes(kind) &&
		['self', '*', groupDid].includes(params.get('authority') ?? 'self') &&
		['*', skey].includes(params.get('skey') ?? '*') &&
		(collections.includes('*') || collections.includes(GROUP_EVENT_COLLECTION)) &&
		(actions.length === 0 || EVENT_WRITES.every((action) => actions.includes(action)))
	);
}

/** What posting needs of the policy: a grant whose permissions write events there as the group, as
 *  the host gives a link at its approval from the approving person's roles' grants, and members
 *  reading the space, for whom the events are. */
function checkedPolicy(
	groupDid: string,
	space: string,
	policy: unknown,
	readers: string[] = [MEMBER_ROLE]
): CheckedSpace {
	const kept = policy as { $type?: unknown; publicRead?: unknown; grants?: unknown } | undefined;
	if (kept?.$type !== GROUP_POLICY_TYPE || kept.publicRead === true) {
		return { state: 'readable', posters: [], space, membersRead: false };
	}
	const skey = calendarSkeyOf(space, groupDid) ?? SPACE_SKEY;
	const grants = (Array.isArray(kept.grants) ? kept.grants : []) as PolicyGrant[];
	const posters = grants.flatMap((grant) => {
		const permissions = Array.isArray(grant.permissions) ? grant.permissions : [];
		return typeof grant.role === 'string' &&
			permissions.some((p) => typeof p === 'string' && postsEvents(p, groupDid, skey))
			? [grant.role]
			: [];
	});
	// A role with `write` puts its holders' records there, a member's RSVP among them, in the
	// writer set, whose records reach every reader: no calendar for answers kept from other members.
	const writers = grants.some((grant) => grant.write === true);
	const membersRead =
		!writers &&
		grants.some((grant) => readers.includes(grant.role as string) && grant.read === true);
	return membersRead && posters.length > 0
		? { state: 'ready', posters, space, membersRead }
		: { state: 'unusable', posters: [], space, membersRead };
}

/** Read as the group, by `com.atproto.space.getSpace`. Not the spec's: the group host's own, which it
 *  serves a group's session as a PDS serves its account's. The spec's way to read a policy is the
 *  `com.atproto.space.policy` record the host publishes in the space. A refused or broken link
 *  throws, as any write would; an outage is `unchecked`. */
async function checkSpace(
	writer: GroupWriter,
	space: string,
	hosts: SpaceHosts = didSpaceHosts
): Promise<CheckedSpace> {
	let found: Record<string, unknown>;
	try {
		found = await xrpc(writer.handle, 'com.atproto.space.getSpace', { query: { space } });
	} catch (e) {
		if (isSpaceNotFound(e)) return { state: 'missing', posters: [], space, membersRead: false };
		if (isLinkBroken(e) || isRoleRefused(e)) throw e;
		console.error(`[groups] the calendar space could not be checked: ${errorKind(e)}`);
		return { state: 'unchecked', posters: [], space, membersRead: false };
	}
	const checked = checkedPolicy(writer.did, space, found.policy);
	if (checked.state !== 'unusable' || checked.membersRead) return checked;
	// `member` is the spec's convention, which a group may rename or delete: the role it gives
	// everyone who joins is the one its role record marks `default`.
	const defaults = await defaultRoles(writer, hosts);
	return defaults.length > 0 ? checkedPolicy(writer.did, space, found.policy, defaults) : checked;
}

const ROLE_COLLECTION = 'org.atgrp.role';

/** The group's role records, read as the group from its members space; none when the link may not
 *  read them, or they could not be read. */
async function roleRecords(writer: GroupWriter, hosts: SpaceHosts): Promise<ListedRecord[]> {
	try {
		return await membersSpace(writer, writer.did, hosts).list(ROLE_COLLECTION);
	} catch (e) {
		console.info(`[groups] the group's roles unread for its calendar: ${errorKind(e)}`);
		return [];
	}
}

/** The group's roles marked `default`. */
async function defaultRoles(writer: GroupWriter, hosts: SpaceHosts): Promise<string[]> {
	const roles = await roleRecords(writer, hosts);
	return roles.filter(({ value }) => value.default === true).map(({ rkey }) => rkey);
}

const shown = ({ state, posters, space }: CheckedSpace): CalendarSpace => ({
	state,
	posters,
	space
});

/** The group's calendar space for members-only events, checked at the host: the one chosen when
 *  they were turned on, or `self`. One chosen that the host no longer has is forgotten, so turning
 *  them on again looks afresh. Nothing is made by looking. */
export async function readCalendarSpace(
	writer: GroupWriter,
	hosts: SpaceHosts = didSpaceHosts
): Promise<CalendarSpace> {
	const own = calendarSpaceUri(writer.did);
	const remembered = await rememberedCalendar(writer.did);
	const found = await checkSpace(writer, remembered ?? own, hosts);
	if (found.state !== 'missing' || !remembered) return shown(found);
	await forgetCalendar(writer.did);
	return remembered === own ? shown(found) : shown(await checkSpace(writer, own, hosts));
}

export async function calendarSpaceState(
	writer: GroupWriter,
	hosts: SpaceHosts = didSpaceHosts
): Promise<CalendarSpaceState> {
	return (await readCalendarSpace(writer, hosts)).state;
}

/** For a link approved before members-only events were on, which may not read the calendar: read
 *  with `reader`, the person's own sign-in, as a member reads it. `ready` when the policy the host
 *  publishes there lets one of their roles post events there as the group, so approving the link
 *  again lets it post them too; `no-role` when it lets none, as for a role made after they were
 *  turned on. Null when it is not ready for them, or the roles could not be read. Throws when it
 *  could not be read, as when it is not there or they may not read it. */
export async function membersOnlyOnApproval(
	reader: SpaceReader,
	groupDid: string,
	personDid: string
): Promise<'ready' | 'no-role' | null> {
	const space = await chosenCalendar(groupDid);
	const policy = {
		space,
		repo: groupDid,
		collection: SPACE_POLICY_COLLECTION,
		rkey: SPACE_POLICY_RKEY
	};
	const [published, roles] = await Promise.all([
		reader.get(policy),
		readRolesAsPerson(reader, groupDid, personDid)
	]);
	const checked = published && checkedPolicy(groupDid, space, published.value.policy);
	if (!checked || checked.state !== 'ready' || !roles) return null;
	return roles.some((role) => checked.posters.includes(role)) ? 'ready' : 'no-role';
}

const LIST_RECORDS = 'com.atproto.space.listRecords';
const LIST_LIMIT = 100;
const MAX_LIST_PAGES = 10;

interface ListedRecord {
	rkey: string;
	value: Record<string, unknown>;
}

/** The group's members space, read with one credential bought with `holder`'s own access. */
function membersSpace(holder: SpaceHolder, groupDid: string, hosts: SpaceHosts) {
	const space = membersSpaceUri(groupDid);
	let credential: Promise<SpaceCredential> | undefined;
	const ask = async (
		host: string,
		audience: string,
		nsid: string,
		query: Record<string, string>
	) => {
		credential ??= hosts
			.repoHost(groupDid)
			.then((authorityHost) => exchangeSpaceCredential(holder, space, authorityHost));
		return readXrpc(
			await fetchWithCredential(await credential, hosts, { host, audience, nsid, query })
		);
	};

	/** One page of `collection`'s records in the group's repo there, and the cursor for the next,
	 *  null on the last; or a throw. Not authenticated: `listRecords` carries no MAC, so nothing
	 *  here shows the values are the group's, as a record read with `getRecord` is shown. */
	const page = async (
		collection: string,
		cursor: string | null,
		limit = LIST_LIMIT
	): Promise<{ records: ListedRecord[]; cursor: string | null }> => {
		const answer = await ask(await hosts.repoHost(groupDid), groupDid, LIST_RECORDS, {
			space,
			repo: groupDid,
			collection,
			limit: String(limit),
			...(cursor ? { cursor } : {})
		});
		if (!answer.ok) throw answerError(LIST_RECORDS, answer);
		const listed = Array.isArray(answer.data.records) ? answer.data.records : [];
		const records: ListedRecord[] = [];
		for (const entry of listed) {
			const { collection: of, rkey, value } = (entry ?? {}) as Record<string, unknown>;
			// A host that ignored the filter must not turn other records into these.
			if (of !== collection || typeof rkey !== 'string') continue;
			const record = value && typeof value === 'object' ? value : {};
			records.push({ rkey, value: record as Record<string, unknown> });
		}
		// The group host answers `cursor: null` on the last page.
		const next = typeof answer.data.cursor === 'string' && answer.data.cursor;
		return { records, cursor: next && next !== cursor && listed.length > 0 ? next : null };
	};

	return {
		/** Every record of `collection` in the group's repo there, or a throw. */
		async list(collection: string): Promise<ListedRecord[]> {
			const records: ListedRecord[] = [];
			let cursor: string | null = null;
			for (let at = 0; at < MAX_LIST_PAGES; at++) {
				const listed = await page(collection, cursor);
				records.push(...listed.records);
				if (!listed.cursor) return records;
				cursor = listed.cursor;
			}
			throw new Error(`${LIST_RECORDS} went past ${MAX_LIST_PAGES} pages`);
		}
	};
}

/** How many of the group's calendar spaces turning members-only events on looks at, at most. */
export const MAX_CALENDAR_CANDIDATES = 20;

/** The group's calendar spaces its index lists, each with when it was listed, read with the first
 *  of `holders` the host lets read the members space, where the index is: the link first, whose
 *  scope reads it once approved for it. The spec's index, which leaves out a space whose policy is
 *  `unlisted`. Refused when none may read it, saying so plainly when the link's scope is what
 *  lacks it (the group host's own `ScopeMissing`); an outage throws. */
async function indexedCalendars(
	groupDid: string,
	holders: SpaceHolder[],
	hosts: SpaceHosts
): Promise<Map<string, string>> {
	let notGranted = false;
	for (const [i, holder] of holders.entries()) {
		let entries;
		try {
			entries = await membersSpace(holder, groupDid, hosts).list(GROUP_SPACE_INDEX_COLLECTION);
		} catch (e) {
			if (!isSpaceAccessDenied(e)) throw e;
			if (i === 0 && e.reason.endsWith('ScopeMissing')) notGranted = true;
			continue;
		}
		const calendars = new Map<string, string>();
		for (const { value } of entries) {
			const { space, createdAt } = value;
			if (typeof space !== 'string' || calendarSkeyOf(space, groupDid) === null) continue;
			if (!calendars.has(space))
				calendars.set(space, typeof createdAt === 'string' ? createdAt : '');
		}
		return calendars;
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
 *  refused. Never changes a policy: one made here lets `admin`, and each role then able to post
 *  the group's public events, post there; a role made later is not added. `holders` are tried in
 *  turn to read the index after the link: the person's own sign-in, which a member reads it with.
 *  A `self` space already there is taken as made, so turning them on again finishes what stopped
 *  partway; this is refused, and nothing remembered, unless it is then ready.
 *
 *  The calendar already chosen is kept while it is still ready, whatever else the group has made
 *  since: the group's members-only events and their RSVPs are there, and choosing another would
 *  leave them behind. It is chosen again only once it is gone or no longer ready. */
export async function turnOnMembersOnly(
	writer: GroupWriter,
	holders: SpaceHolder[] = [],
	hosts: SpaceHosts = didSpaceHosts
): Promise<CalendarSpace> {
	const remembered = await rememberedCalendar(writer.did);
	if (remembered) {
		const kept = await checkSpace(writer, remembered, hosts);
		if (kept.state === 'unchecked') throw new GroupEventRefused('calendar-space-unchecked');
		if (kept.state === 'ready') return shown(kept);
	}
	const indexed = await indexedCalendars(writer.did, [writer, ...holders], hosts);
	const checked: CheckedSpace[] = [];
	for (const space of candidates(writer.did, indexed)) {
		const found = await checkSpace(writer, space, hosts);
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
	// the space is made for admins alone, as before.
	const policy = calendarPolicy(postingRolesOf(await roleRecords(writer, hosts)));
	try {
		await xrpc(writer.handle, 'com.atproto.space.createSpace', {
			body: { spaceType: CALENDAR_SPACE_TYPE, skey: SPACE_SKEY, policy }
		});
	} catch (e) {
		// The group host's name, as the reference PDS's; the spec names none.
		if (!(e instanceof XrpcError && e.error === 'SpaceAlreadyExists')) throw e;
	}
	const made = await checkSpace(writer, own, hosts);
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

	const result = await xrpc(writer.handle, 'com.atproto.space.putRecord', {
		body: { repo: writer.did, space, collection: GROUP_EVENT_COLLECTION, rkey: input.rkey, record }
	});
	return { uri: membersOnlyEventUri(writer.did, input.rkey, space), cid: String(result.cid) };
}

/** Before a public save: refused when the calendar space already has a members-only event under
 *  `rkey`, which stays members-only, so no public copy is made under its key. A group with no
 *  calendar space has none to find, nor has a link that may not read one before any is chosen.
 *  Fails closed otherwise: once a calendar is chosen, a link that may not read it may not save. */
export async function refuseMembersOnlyKey(
	writer: GroupWriter,
	rkey: string,
	hosts: SpaceHosts = didSpaceHosts
): Promise<void> {
	const remembered = await rememberedCalendar(writer.did);
	let found: SpaceRecord | null;
	try {
		found = await credentialSpaceReader({ handle: writer.handle }, hosts).get({
			space: remembered ?? calendarSpaceUri(writer.did),
			repo: writer.did,
			collection: GROUP_EVENT_COLLECTION,
			rkey
		});
	} catch (e) {
		if (isSpaceAccessDenied(e)) {
			if (!remembered || isSpaceNotFoundReason(e.reason)) return;
			throw new GroupEventRefused('key-not-granted');
		}
		if (isLinkBroken(e) || isRoleRefused(e)) throw e;
		console.error(`[groups] a public event's key could not be checked: ${errorKind(e)}`);
		throw new GroupEventRefused('key-unchecked');
	}
	if (found) throw new GroupEventRefused('members-only');
}

/** The host answers the same for an event already gone. Members' RSVPs to it stay in their own
 *  repos, answering nothing. */
export async function deleteMembersOnlyEvent(writer: GroupWriter, rkey: string): Promise<void> {
	await xrpc(writer.handle, 'com.atproto.space.deleteRecord', {
		body: {
			repo: writer.did,
			space: await chosenCalendar(writer.did),
			collection: GROUP_EVENT_COLLECTION,
			rkey
		}
	});
}

/** A members-only event as stored, read as the group with its space credential, for its edit page;
 *  null when it is not there, or the host does not let the link read the space. */
export async function readMembersOnlyEventAsGroup(
	writer: GroupWriter,
	rkey: string,
	hosts: SpaceHosts = didSpaceHosts
): Promise<SpaceRecord | null> {
	try {
		return await credentialSpaceReader({ handle: writer.handle }, hosts).get({
			space: await chosenCalendar(writer.did),
			repo: writer.did,
			collection: GROUP_EVENT_COLLECTION,
			rkey
		});
	} catch (e) {
		if (isSpaceAccessDenied(e)) return null;
		throw e;
	}
}

/** Whether the group's calendar is still for its members alone, read as the group, for a page that
 *  shows one of its events as members-only. */
export async function calendarPrivacyAsGroup(
	writer: GroupWriter,
	hosts: SpaceHosts = didSpaceHosts
): Promise<CalendarPrivacy> {
	const reader = credentialSpaceReader({ handle: writer.handle }, hosts);
	return readCalendarPrivacy(reader, writer.did, await chosenCalendar(writer.did));
}
