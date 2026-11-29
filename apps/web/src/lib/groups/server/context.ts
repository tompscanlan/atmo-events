// The one way into a group page, so no route makes a lookup of its own that could reveal
// a group. A visitor sees a group only through its declaration; a person the group host lets
// read its meta space sees it with their own access; someone who linked it sees it as the
// group does. Every refusal is the same 404.
import { waitUntil } from 'cloudflare:workers';
import { error } from '@sveltejs/kit';
import type { OAuthSession } from '@atcute/oauth-node-client';
import type { CallerSession } from '#lib/private-events/server/caller.js';
import type { SpaceReader } from '#lib/spaces/server/space-read.js';
import {
	isSpaceAccessDenied,
	type SpaceAccessDenied,
	type SpaceHosts
} from '#lib/spaces/server/space-credential.js';
import {
	ACTOR_GROUPS_NSID,
	groupAbilities,
	holdsConfirmationGrant,
	holdsEveryAbility,
	holdsMetaRead,
	holdsParticipate,
	holdsRpc,
	JOIN_REQUEST_NSID,
	type GroupAbilities
} from '../scopes';
import {
	isDeclared,
	linkSpaces,
	linkStillAtHost,
	readCachedProfiles,
	readLinkedMeta,
	readPublicMeta,
	repoHasDeclaration,
	resolveGroup,
	storeCachedProfile,
	syncDeclarationIndex,
	type CachedGroupProfile,
	type GroupMeta,
	type GroupProfile,
	type LinkedMeta,
	type ResolvedGroup
} from './group';
import { PROFILE_FRESH_MS } from './declared';
import { groupPicturePath } from '../ids';
import { requireGroupsEnabled } from './enabled';
import { allowedHostOrigin, groupHostCheck } from './host-api';
import { confirmAdmitted, forgetJoinRequest, hasConfirmation, joinRequested } from './confirmation';
import { actorGroups, HostLacksMethod, ownJoinRequest } from './host';
import {
	isMemberAsPerson,
	isPermissionRefusal,
	personReader,
	readMetaAsPerson,
	type PersonalMeta
} from './person';
import {
	groupHandle,
	groupSession,
	groupSignInAvailable,
	hasGroupSession,
	linkAskedCurrentScope,
	postRefused
} from './sign-in';
import { errorKind, isLinkBroken, isRoleRefused, type XrpcHandle } from './xrpc';

/** Byte for byte, so the causes cannot be told apart. */
export const GROUP_NOT_FOUND = 'Group not found';

/** When the host could not say whether the person may see a group they are in. */
export const GROUP_UNCHECKED = 'This group could not be checked right now. Try again shortly.';

/** To someone who linked the group, whose role does not let the link post as it. */
export const NO_POSTING = "Your role in this group doesn't let you post its events.";

export interface GroupView {
	did: string;
	handle: string | null;
	name: string;
	description: string | null;
	/** Its website, as its about record gives it: only an http(s) URL. */
	website: string | null;
	/** Where this site serves its picture, for a public group whose about record names one. */
	avatar: string | null;
	/** The group's own address, from its verified handle: see `groupHome`. */
	home: string | null;
	/** Its group host's own site: the origin of the PDS its DID document names. */
	hostSite: GroupHostSite | null;
	/** Whether this site acts at its group host at all, any host it asks (`allowedHostOrigin`) that
	 *  passed the check of a group host (`groupHostCheck`): joining it, reading it with the caller's
	 *  own access, and posting for it through a link. */
	canAct: boolean;
	/** Present when the caller linked the group and the session still works. */
	linked: LinkedGroup | null;
	/** The caller linked it, but the group's PDS no longer takes the session. */
	relink: boolean;
	/** The caller has a link stored here, working or not, so they can unlink it. */
	hasLink: boolean;
	/** The caller's link was approved at a host that is no longer the group's: the group moved. The
	 *  link is never used; approving again at the group's host now replaces it. */
	moved: boolean;
	/** The caller's link could not reach the group's host just now, so the page shows what a
	 *  visitor sees. */
	unreachable: boolean;
	/** Present when the group host let the caller read the group with their own access. */
	personal: PersonalMeta | null;
	/** The caller's own read of the group could not be made just now: its host down, slow or
	 *  answering an error, or unclear about a group they are in. Never for a refusal, nor for anyone
	 *  it was not tried for. The page says so, and offers nothing. */
	unchecked: boolean;
	/** Whether the host's records count the caller a member; null when they could not be read. */
	member: boolean | null;
	/** For a member whose sign-in may write it: whether their own confirmation is there. Null for
	 *  anyone else, and when it could not be read. */
	confirmed: boolean | null;
	/** A member let in on a request they made here, on the load that writes their confirmation for
	 *  it: the page says they are a member now. */
	admitted: boolean;
	/** Not a member, with a request to join made here noted as not yet admitted: shown as waiting.
	 *  The host is asked whether it still waits when their sign-in may ask it; otherwise the note,
	 *  this site's own, says so alone. */
	requested: boolean;
	/** A request made here that the host no longer has waiting, its note forgotten on this view:
	 *  turned down, or withdrawn elsewhere, which the host does not tell apart. */
	requestGone: boolean;
	/** Signed in, at a group whose host this site acts at, without the group permissions their own sign-in
	 *  needs to join it or see it as a member, or with them refused by their server or the host. */
	askAccess: boolean;
}

export interface LinkedGroup {
	meta: LinkedMeta;
	listed: boolean;
	/** What the session's granted scope lets it do; the host still checks the roles at each write. */
	can: GroupAbilities;
	/** The link was approved for less than this site asks for now, and lacks some of it: approving
	 *  again may bring the rest. False once it was approved for all of it, whatever the roles kept. */
	reapprove: boolean;
}

export interface GroupWriter {
	did: string;
	handle: XrpcHandle;
	/** Where the group's spaces are read through the link: the host it was approved at, never one
	 *  its DID document names since (`linkSpaces`). */
	spaces: SpaceHosts;
}

/** The longest a page waits on the reads through a link, every call in them together: each call
 *  has its own limit, and a host that is down would otherwise cost the sum of them. */
export const LINKED_READ_LIMIT_MS = 10_000;

type LinkedRead = LinkedGroup | 'refused' | 'no-role' | 'unreachable';

/** `unreachable` when the group's host did not answer in time, or failed: the page then shows
 *  what a visitor sees, never an error, so the person can still see its events and unlink it. */
async function linkedRead(
	session: OAuthSession,
	groupDid: string,
	personDid: string
): Promise<LinkedRead> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const late = new Promise<'unreachable'>((resolve) => {
		timer = setTimeout(() => {
			console.warn(`[groups] ${groupDid}: ${personDid}'s link had no answer in time`);
			resolve('unreachable');
		}, LINKED_READ_LIMIT_MS);
	});
	try {
		return await Promise.race([readLinked(session, groupDid, personDid), late]);
	} finally {
		clearTimeout(timer);
	}
}

async function readLinked(
	session: OAuthSession,
	groupDid: string,
	personDid: string
): Promise<LinkedRead> {
	const handle = groupHandle(session, personDid);
	try {
		const [meta, listed, token, current, refused] = await Promise.all([
			readLinkedMeta(handle, groupDid, linkSpaces(session)),
			repoHasDeclaration(handle, groupDid),
			// As granted at the approval; a refresh would not change it.
			session.getTokenInfo(false),
			linkAskedCurrentScope(groupDid, personDid),
			postRefused(groupDid, personDid)
		]);
		const can = groupAbilities(token.scope, groupDid);
		return {
			meta,
			listed,
			// The host refused a post for their role since: approving again would not bring it back.
			can: refused ? { ...can, post: false } : can,
			reapprove: !current && !holdsEveryAbility(can)
		};
	} catch (e) {
		if (isLinkBroken(e)) return 'refused';
		// Their role was lowered or taken away, so the session's scope or its credential for the
		// meta space was refused: the page shows the group as they may see it without the link,
		// since linking again would bring back the same link.
		if (isRoleRefused(e)) {
			const why = isSpaceAccessDenied(e) ? e.reason : errorKind(e);
			console.info(`[groups] ${groupDid} refused ${personDid}'s link: ${why}`);
			return 'no-role';
		}
		console.error(`[groups] ${groupDid}: ${personDid}'s link could not read it: ${errorKind(e)}`);
		return 'unreachable';
	}
}

/** Whether the person's groups at the group's own host include it, by that host's own list; null
 *  when their sign-in can't ask for it, or the host did not answer; `no-list` when the host has no
 *  such list, which is not the spec's. */
async function hostListsGroup(
	caller: CallerSession,
	groupDid: string,
	hostOrigin: string
): Promise<boolean | null | 'no-list'> {
	if (!holdsRpc(caller.scope, ACTOR_GROUPS_NSID)) return null;
	try {
		return (await actorGroups(caller, hostOrigin)).some((group) => group.did === groupDid);
	} catch (e) {
		if (e instanceof HostLacksMethod) return 'no-list';
		console.warn(`[groups] ${caller.did}'s groups could not be listed: ${errorKind(e)}`);
		return null;
	}
}

/** Listed, or a list their sign-in may ask for that did not come: only the host's answer that
 *  leaves the group out says no. A host with no list cannot say they are in it, so it is no. */
async function knowsGroup(
	caller: CallerSession,
	groupDid: string,
	hostOrigin: string
): Promise<boolean> {
	if (!holdsRpc(caller.scope, ACTOR_GROUPS_NSID)) return false;
	const listed = await hostListsGroup(caller, groupDid, hostOrigin);
	return listed === true || listed === null;
}

/** Whether the person is a member. An ambiguous refusal of the members space is settled by the
 *  host's own list of their groups, so a brief failure never shows a member a Join button: null,
 *  could not tell, unless the list says they are not in it, as at a host with no such list. */
async function membershipOf(
	caller: CallerSession,
	reader: SpaceReader,
	groupDid: string,
	hostOrigin: string
): Promise<boolean | null | 'no-permission'> {
	try {
		return await isMemberAsPerson(reader, groupDid, caller.did);
	} catch (e) {
		if (isPermissionRefusal(e)) return 'no-permission';
		if (isSpaceAccessDenied(e) && isAmbiguousDenial(e)) {
			return (await hostListsGroup(caller, groupDid, hostOrigin)) === false ? false : null;
		}
		console.warn(`[groups] ${groupDid}: ${caller.did}'s membership could not be read:`, e);
		return null;
	}
}

/** A PDS answers SpaceNotFound for a refusal, and also when it could not reach the space's
 *  authority: a reason to hide the space, never to act on it. */
const isAmbiguousDenial = (e: SpaceAccessDenied) => e.reason.endsWith('SpaceNotFound');

interface PersonalRead {
	meta: PersonalMeta | null;
	member: boolean | null;
	confirmed: boolean | null;
	/** Let in on a request made here, its confirmation written on this load. */
	admitted: boolean;
	/** Their PDS or the host refused the permission or the app, not the person: they are asked to
	 *  allow atmo again. */
	refused: boolean;
	/** The host could not be asked about a group the person is in: never a reason to act, only to
	 *  say "try again". */
	unsure: boolean;
}

/** A member's own confirmation. Written for a request they made here, by its note, on the first
 *  load of the page that finds them a member: perhaps the site loading the page ahead when they
 *  point at a link to it, and perhaps after that request was turned down, when they became a member
 *  another way while the note was kept (./confirmation.ts). Shown as there while the write goes on
 *  after the page is sent; a failure keeps the note, and the next load tries again. Otherwise only
 *  read, so the page can offer to confirm. */
async function ownConfirmation(
	caller: CallerSession,
	reader: SpaceReader,
	groupDid: string
): Promise<boolean | null | 'admitted'> {
	if (await joinRequested(caller.did, groupDid)) {
		waitUntil(confirmAdmitted(caller, groupDid));
		return 'admitted';
	}
	return hasConfirmation(reader, groupDid, caller.did).catch((e) => {
		console.warn(`[groups] ${groupDid}: ${caller.did}'s confirmation could not be read:`, e);
		return null;
	});
}

/** A request to join made here, for someone who is not a member: `waiting` by the note, unless the
 *  host, asked when their sign-in may ask it, says it no longer has it, which makes it `gone` and
 *  the note forgotten. A host that does not answer leaves the note to say. The note's own expiry
 *  stays, for the sign-ins that may not ask. */
async function requestState(
	caller: CallerSession,
	group: ResolvedGroup
): Promise<'none' | 'waiting' | 'gone'> {
	if (!(await joinRequested(caller.did, group.did))) return 'none';
	if (!holdsRpc(caller.scope, JOIN_REQUEST_NSID)) return 'waiting';
	const waiting = await ownJoinRequest(caller, group).catch((e) => {
		// The host cannot say, which is no failure: the note says alone, as for an older sign-in.
		if (e instanceof HostLacksMethod) return null;
		console.warn(
			`[groups] ${caller.did}'s request to ${group.did} was not read back: ${errorKind(e)}`
		);
		return null;
	});
	if (waiting !== false) return 'waiting';
	await forgetJoinRequest(caller.did, group.did);
	return 'gone';
}

/** The group read with the caller's own access, at its host's checked origin, whether they are a
 *  member, and, for a member, whether they confirmed it. */
async function personalRead(
	caller: CallerSession,
	groupDid: string,
	hostOrigin: string
): Promise<PersonalRead> {
	const reader = personReader(caller, { did: groupDid, origin: hostOrigin });
	let meta: PersonalMeta;
	try {
		meta = await readMetaAsPerson(reader, groupDid);
	} catch (e) {
		if (isSpaceAccessDenied(e)) {
			const unsure = isAmbiguousDenial(e) && (await knowsGroup(caller, groupDid, hostOrigin));
			return {
				meta: null,
				member: null,
				confirmed: null,
				admitted: false,
				refused: false,
				unsure
			};
		}
		console.error(`[groups] ${groupDid}: the meta space could not be read for ${caller.did}:`, e);
		return {
			meta: null,
			member: null,
			confirmed: null,
			admitted: false,
			refused: false,
			unsure: true
		};
	}
	const membership = await membershipOf(caller, reader, groupDid, hostOrigin);
	const member = membership === 'no-permission' ? null : membership;
	const own =
		member && holdsConfirmationGrant(caller.scope, 'create', groupDid)
			? await ownConfirmation(caller, reader, groupDid)
			: null;
	return {
		meta,
		member,
		confirmed: own === 'admitted' ? true : own,
		admitted: own === 'admitted',
		refused: membership === 'no-permission',
		unsure: false
	};
}

/** The longest a page waits on a read as anyone. One that takes longer goes on, so the next view
 *  has what it finds. */
export const PUBLIC_READ_LIMIT_MS = 3_000;

type PublicRead = GroupMeta | 'closed' | 'no-answer';

/** A copy read at the group's host within PROFILE_FRESH_MS. */
function isCurrent(cached: CachedGroupProfile | null | undefined): boolean {
	return cached?.checkedAt !== undefined && Date.now() - cached.checkedAt < PROFILE_FRESH_MS;
}

/** The group read as anyone (`readPublicMeta`), at its host's checked origin. What it finds is kept
 *  for the lists, and a group its host says is closed to anyone loses its copy. A refusal of anything
 *  else, or a host down, slow or switched off, is `no-answer`, and the copy stays. Never throws. */
async function publicRead(group: ResolvedGroup, origin: string): Promise<PublicRead> {
	const store = (meta: GroupMeta) =>
		storeCachedProfile(group, meta).catch((e) => {
			console.warn(`[groups] ${group.did}: the cached profile could not be stored:`, e);
		});
	const reading = readPublicMeta(group.did, origin).then(
		async (meta): Promise<PublicRead> => {
			await store(meta === 'closed' ? { profile: null, public: false } : meta);
			return meta;
		},
		(e): PublicRead => {
			console.warn(`[groups] ${group.did}: no answer to a read as anyone: ${errorKind(e)}`);
			return 'no-answer';
		}
	);
	waitUntil(reading);
	let timer: ReturnType<typeof setTimeout> | undefined;
	const late = new Promise<'no-answer'>((resolve) => {
		timer = setTimeout(() => resolve('no-answer'), PUBLIC_READ_LIMIT_MS);
	});
	try {
		return await Promise.race([reading, late]);
	} finally {
		clearTimeout(timer);
	}
}

/** `person` is the caller's own session, for the page that reads the group as they may see it. */
export async function groupView(
	actor: string,
	callerDid: string | null,
	person: CallerSession | null = null
): Promise<GroupView> {
	requireGroupsEnabled();
	const group = await resolveGroup(actor);
	if (!group) error(404, GROUP_NOT_FOUND);
	/** Its group host, when it is one this site asks at all and not a server found to be no group
	 *  host. Acts there are offered only once it passed the check; one down or slow is still read,
	 *  as a stopped host is. */
	const allowed = allowedHostOrigin(group.pds);
	const checking = allowed === null ? null : groupHostCheck(allowed);

	let linked: GroupView['linked'] = null;
	let relink = false;
	let hasLink = false;
	let unreachable = false;
	let session: OAuthSession | null = null;
	if (callerDid) {
		try {
			session = await groupSession(group.did, callerDid);
		} catch (e) {
			// A stored session that no longer restores: linking again replaces it.
			console.warn(`[groups] ${callerDid}'s session for ${group.did} did not restore:`, e);
			relink = true;
		}
		hasLink = relink || session !== null;
	}
	const hostCheck = (await checking) ?? 'not-a-host';
	const hostOrigin = hostCheck === 'not-a-host' ? null : allowed;
	// A link is read only while the host it was approved at is still the group's host, and through
	// that host. One to a group that moved is shown as moved, to approve again at its new host; one
	// at a host this site no longer asks can only come off.
	const stillAtHost =
		session && hostOrigin !== null ? await linkStillAtHost(session, group) : false;
	const moved = stillAtHost === false && session !== null && hostOrigin !== null;
	if (session && callerDid && stillAtHost !== false) {
		const read = await linkedRead(session, group.did, callerDid);
		if (read === 'refused') relink = true;
		else if (read === 'unreachable') unreachable = true;
		else if (read !== 'no-role') {
			linked = read;
			await storeCachedProfile(group, read.meta).catch((e) => {
				console.warn(`[groups] ${group.did}: the cached profile could not be stored:`, e);
			});
			// Listed or unlisted by the group host itself, perhaps, which the index may not know yet.
			await syncDeclarationIndex(group.did, read.listed);
		}
	}

	// Only for a group at a host this site asks, and read at that host's origin: a group anywhere
	// else shows only through its declaration.
	const caller = person && person.did === callerDid ? person : null;
	let personal: PersonalRead = {
		meta: null,
		member: null,
		confirmed: null,
		admitted: false,
		refused: false,
		unsure: false
	};
	if (hostOrigin !== null && caller && holdsMetaRead(caller.scope)) {
		personal = await personalRead(caller, group.did, hostOrigin);
		if (personal.meta && !linked) {
			await storeCachedProfile(group, personal.meta).catch((e) => {
				console.warn(`[groups] ${group.did}: the cached profile could not be stored:`, e);
			});
		}
	}

	// Without a working link or their own access the caller sees what any visitor does, so the
	// declaration decides, even for someone whose link broke. Except that someone with a link
	// stored here still gets the page, to unlink it: bare, with only what anyone could learn, its
	// handle and public events, never a cached name.
	let bare = false;
	if (!linked && !personal.meta) {
		let declared: boolean;
		try {
			declared = await isDeclared(group.did);
		} catch (e) {
			console.error(`[groups] ${group.did}: the declaration could not be read:`, e);
			error(503, 'Groups are unavailable right now');
		}
		if (!declared && !hasLink) {
			error(personal.unsure ? 503 : 404, personal.unsure ? GROUP_UNCHECKED : GROUP_NOT_FOUND);
		}
		bare = !declared;
	}

	const request =
		personal.member === false && caller !== null
			? await requestState(caller, group)
			: ('none' as const);
	const read = linked?.meta.profile ?? personal.meta?.profile;
	const stored = read || bare ? null : (await readCachedProfiles([group.did])).get(group.did);
	let cached: GroupProfile | null = stored ?? null;
	// A declared group not read for the caller any other way is read as anyone, unless its copy is
	// current.
	if (!linked && !personal.meta && !bare && hostOrigin !== null && !isCurrent(stored)) {
		const found = await publicRead(group, hostOrigin);
		if (found === 'closed') cached = null;
		else if (found !== 'no-answer') cached = found.public ? found.profile : null;
	}
	const profile = read ?? cached ?? null;
	// Only a public group's picture is served, as the copy kept for it names it.
	const shownPublic = (linked?.meta ?? personal.meta)?.public ?? true;
	return {
		did: group.did,
		handle: group.handle,
		name: profile?.name ?? group.handle ?? group.did,
		description: profile?.description ?? null,
		website: profile?.website ?? null,
		avatar: profile?.avatar && shownPublic ? groupPicturePath(group.did, profile.avatar.cid) : null,
		home: groupHome(group.handle),
		hostSite: groupHostSite(group.pds),
		canAct: groupSignInAvailable() && hostCheck === 'host',
		linked,
		relink,
		hasLink,
		moved,
		unreachable,
		personal: personal.meta,
		unchecked: personal.unsure,
		member: personal.member,
		confirmed: personal.confirmed,
		admitted: personal.admitted,
		requested: request === 'waiting',
		requestGone: request === 'gone',
		askAccess:
			hostOrigin !== null &&
			caller !== null &&
			(!holdsParticipate(caller.scope) || personal.refused)
	};
}

/** The group's own address: its handle, which was checked both ways, as a web address. Whatever
 *  is served there is the group's to say: a group host may send a visitor at a group's address on
 *  to the group's page there (bluesky-social/group-host does), and a handle on a domain of the
 *  group's own may serve anything. So it is only ever shown as the group's own address, never as
 *  its group host. Null without a handle. */
export function groupHome(handle: string | null): string | null {
	if (!handle) return null;
	try {
		const url = new URL(`https://${handle}/`);
		return url.hostname === handle.toLowerCase() && url.pathname === '/' ? url.href : null;
	} catch {
		return null;
	}
}

export interface GroupHostSite {
	/** The origin, as a link. */
	url: string;
	/** Its host name, as the link is labelled. */
	name: string;
}

/** The group host's own site, where its groups' members, requests to join and roles are managed:
 *  the origin of the PDS the group's DID document names, which for a group at this site's group
 *  host is the host this site was set up with. Only its origin, since no path is the same at every
 *  group host. Null for one that is not an https (or, for a local host, http) address. */
export function groupHostSite(pds: string | null | undefined): GroupHostSite | null {
	if (!pds) return null;
	try {
		const url = new URL(pds);
		if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
		return { url: `${url.origin}/`, name: url.host };
	} catch {
		return null;
	}
}

/** For a write as the group: the caller's own linked session, or the same 404. Only while the host
 *  the link was approved at is still the group's host; the writes go to that host. */
export async function requireGroupWriter(
	groupDid: string,
	callerDid: string | null
): Promise<GroupWriter> {
	return (await linkedWriter(groupDid, callerDid)).writer;
}

async function linkedWriter(
	groupDid: string,
	callerDid: string | null
): Promise<{ writer: GroupWriter; session: OAuthSession }> {
	requireGroupsEnabled();
	if (!callerDid) error(404, GROUP_NOT_FOUND);
	const session = await groupSession(groupDid, callerDid).catch(() => null);
	if (!session) error(404, GROUP_NOT_FOUND);
	const group = await resolveGroup(groupDid);
	if (!group || (await linkStillAtHost(session, group)) === false) error(404, GROUP_NOT_FOUND);
	const writer = {
		did: groupDid,
		handle: groupHandle(session, callerDid),
		spaces: linkSpaces(session)
	};
	return { writer, session };
}

/** As `requireGroupWriter`, with what the scope the host granted the link lets it do, as the page
 *  reads it to offer its controls: for a command that only some links may run, which the host
 *  alone would not refuse. A scope that cannot be read holds nothing. */
export async function requireLinkedAbilities(
	groupDid: string,
	callerDid: string | null
): Promise<{ writer: GroupWriter; can: GroupAbilities }> {
	const { writer, session } = await linkedWriter(groupDid, callerDid);
	const scope = await session.getTokenInfo(false).then(
		(token) => token.scope,
		() => ''
	);
	return { writer, can: groupAbilities(scope, groupDid) };
}

/** For unlinking: the caller's stored link, working or not, or the same 404. It is not
 *  restored, so a link the host refuses, or one that no longer restores, still comes off. */
export async function requireStoredLink(
	groupDid: string,
	callerDid: string | null
): Promise<string> {
	requireGroupsEnabled();
	if (!callerDid) error(404, GROUP_NOT_FOUND);
	if (!(await hasGroupSession(groupDid, callerDid))) error(404, GROUP_NOT_FOUND);
	return callerDid;
}

/** Always the DID, never a handle, which a group can change. */
export function groupPath(groupDid: string, sub?: string): string {
	return sub ? `/groups/${groupDid}/${sub}` : `/groups/${groupDid}`;
}
