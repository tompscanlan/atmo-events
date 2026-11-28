// Signing in as a group: an OAuth session on the group's account, approved at its group
// host by someone who holds a role there, and kept under the person here who started it.
// Those are meant to be the same person, but the host signs in whoever approves, so someone
// who can also sign in as another account could approve as that one. It is a second
// client beside the library's, with its own client_id, so its sessions are never ones a
// `did` cookie restores and its sign-in state never reaches the library's callback, which
// would finish any state in its store and sign the browser in as the group.
import { env } from 'cloudflare:workers';
import {
	OAuthClient,
	scope,
	type ClientAssertionPrivateJwk,
	type OAuthSession,
	type Store,
	type StoredSession,
	type StoredState
} from '@atcute/oauth-node-client';
import type { Did } from '@atcute/lexicons';
import { createActorResolver } from '@svelte-atproto/oauth/network';
import { oauthRequestLock } from '#lib/atproto/server/oauth.js';
import { oauthOrigin } from '#lib/atproto/server/origin.js';
import { timeLimitedNetwork } from '#lib/spaces/server/other-servers.js';
import { GROUP_EVENT_COLLECTION } from '../ids';
import {
	CALENDAR_MANAGE_SCOPE_BEFORE,
	groupAbilities,
	GROUP_META_READ_SCOPE,
	GROUP_SPACE_INDEX_SCOPE,
	GROUP_SPACE_INDEX_SCOPE_NAMED,
	MEMBERS_ONLY_SCOPES
} from '../scopes';
import { groupsEnabled } from './enabled';
import { forgetHeldAtGroupHost } from './group';
import { listKeys, prefixedKV } from './kv';
import type { XrpcHandle } from './xrpc';
import webManifest from '../../../../static/site.webmanifest?raw';

export const GROUP_CLIENT_METADATA_PATH = '/oauth/group/client-metadata.json';
export const GROUP_CALLBACK_PATH = '/oauth/group/callback';
/** The library's, which serves the same key. */
const JWKS_PATH = '/oauth/jwks.json';

/** How the group host shows this site when someone approves a link: by the name and the 192 px
 *  PNG icon the site's web manifest gives, so the two never differ. */
const manifest = JSON.parse(webManifest) as {
	name: string;
	icons: { src: string; sizes: string; type: string }[];
};
const LOGO_PATH = manifest.icons.find(
	(icon) => icon.sizes === '192x192' && icon.type === 'image/png' && icon.src.startsWith('/')
)?.src;

const SESSION_PREFIX = 'group:session:';
/** A group host keeps a confidential client's grant 90 days from its last refresh, and the session
 *  is stored again at each refresh: one unused that long is dead at the host too, and goes from
 *  here, so the group shows as not linked, to link again. */
const SESSION_TTL_SECONDS = 90 * 86_400;
/** The scope this site asked for when each link was approved, beside the session, so a link
 *  approved before the asked scope grew can be told from one whose roles withheld the rest. */
const ASKED_PREFIX = 'group:asked:';
/** The notes beside a link end with an unused link's session. A link in use is stored again at
 *  each refresh, which renews the note of what it was approved for too. A refused post's note is
 *  not renewed: once it ends, posting is offered again, and a refusal notes it again. */
const NOTE_TTL = { expirationTtl: SESSION_TTL_SECONDS };
/** A link whose public post the host refused for the person's role, which a refresh of the token
 *  would not show: its granted scope stays what it was at approval. */
const POST_REFUSED_PREFIX = 'group:post-refused:';
const STATE_PREFIX = 'group:state:';
const STATE_TTL_SECONDS = 600;

/** The host keeps or drops each scope whole, so the meta read is its own scope and
 *  survives for a member whose roles grant no writes, and each of members-only events' writes is
 *  its own too. Every scope for one space names the same key, since the host's approval page
 *  cannot show one space as two rows. Turning members-only events on reads the group's index of
 *  its spaces, in the members space. */
export const GROUP_SESSION_SCOPE = [
	'atproto',
	GROUP_META_READ_SCOPE,
	scope.repo({ collection: [GROUP_EVENT_COLLECTION] }),
	scope.blob({ accept: ['image/*'] }),
	...MEMBERS_ONLY_SCOPES
].join(' ');

/** What was asked before the read of the group's index of its spaces named no collection, or
 *  before making the calendar space named `read`, or both: the same ask, so a link approved for it
 *  is not asked to approve again. */
const INDEX_NAMED = GROUP_SESSION_SCOPE.replace(
	GROUP_SPACE_INDEX_SCOPE,
	GROUP_SPACE_INDEX_SCOPE_NAMED
);
const ASKED_BEFORE = new Set(
	[GROUP_SESSION_SCOPE, INDEX_NAMED].flatMap((asked) => [
		asked,
		asked.replace(MEMBERS_ONLY_SCOPES[0], CALENDAR_MANAGE_SCOPE_BEFORE)
	])
);

/** A loopback client cannot have a second client_id. One client serves every group host: it finds
 *  each group's host from the group's DID. */
export function groupSignInAvailable(): boolean {
	return Boolean(
		env.OAUTH_PUBLIC_URL && env.CLIENT_ASSERTION_KEY && env.OAUTH_SESSIONS && groupsEnabled()
	);
}

// A DID holds no `/`.
const personPrefix = (personDid: string) => `${SESSION_PREFIX}${personDid}/`;
/** Each store of a session, at linking and at every refresh, also renews the note of what the
 *  link was approved for, so a link in use never loses it. */
function sessionStore(personDid: string): Store<Did, StoredSession> {
	const store = prefixedKV<Did, StoredSession>(env.OAUTH_SESSIONS, personPrefix(personDid), {
		ttl: SESSION_TTL_SECONDS
	});
	return {
		...store,
		async set(groupDid, session) {
			await store.set(groupDid, session);
			const key = askedKey(personDid, groupDid);
			const asked = await env.OAUTH_SESSIONS.get(key, 'text');
			if (asked !== null) await env.OAUTH_SESSIONS.put(key, asked, NOTE_TTL);
		}
	};
}

// Per binding, so a test's fresh env gets fresh clients; per person, since each person's
// sessions are their own store. Kept per isolate for the metadata and DPoP nonce caches.
const clients = new WeakMap<KVNamespace, Map<string, OAuthClient>>();

/** `personDid` null is the client that serves the metadata, which holds no session. */
function clientFor(personDid: string | null): OAuthClient {
	const kv = env.OAUTH_SESSIONS;
	let byPerson = clients.get(kv);
	if (!byPerson) clients.set(kv, (byPerson = new Map()));
	const key = personDid ?? '';
	let client = byPerson.get(key);
	if (!client) {
		client = buildClient(key, sessionStore(key));
		byPerson.set(key, client);
	}
	return client;
}

/** `lock` names the client's own request lock. */
function buildClient(lock: string, sessions: Store<Did, StoredSession>): OAuthClient {
	// The library's origin, so a trailing slash in the setting is the same client.
	const origin = oauthOrigin(env.OAUTH_PUBLIC_URL);
	// Every call to the group host, its sign-in and the group's own session alike, with the same
	// time limit as other servers: a page waits on them.
	const network = timeLimitedNetwork();
	return new OAuthClient({
		metadata: {
			client_id: origin + GROUP_CLIENT_METADATA_PATH,
			redirect_uris: [origin + GROUP_CALLBACK_PATH],
			scope: GROUP_SESSION_SCOPE,
			jwks_uri: origin + JWKS_PATH,
			client_name: manifest.name,
			...(LOGO_PATH ? { logo_uri: origin + LOGO_PATH } : {})
		},
		keyset: [JSON.parse(env.CLIENT_ASSERTION_KEY) as ClientAssertionPrivateJwk],
		actorResolver: createActorResolver({ network }),
		fetch: network.fetch as typeof fetch,
		stores: {
			sessions,
			states: prefixedKV<string, StoredState>(env.OAUTH_SESSIONS, STATE_PREFIX, {
				ttl: STATE_TTL_SECONDS
			})
		},
		requestLock: (name, operation) => oauthRequestLock(`group:${lock}:${name}`, operation)
	});
}

/** Revokes a session a new link replaced in the store, so its grant does not stay live at the
 *  group's PDS until it expires. Through a client that holds that session alone, so the new one,
 *  stored under the same key, is left as it is. Logged, not thrown: the new link works either way. */
async function revokeReplaced(
	groupDid: string,
	personDid: string,
	replaced: StoredSession
): Promise<void> {
	const held = new Map<Did, StoredSession>([[groupDid as Did, replaced]]);
	const only: Store<Did, StoredSession> = {
		get: (did) => held.get(did),
		set: (did, session) => void held.set(did, session),
		delete: (did) => void held.delete(did),
		clear: () => held.clear()
	};
	try {
		await buildClient(`${personDid}:replaced`, only).revoke(groupDid as Did);
	} catch (e) {
		console.warn(`[groups] revoking ${personDid}'s replaced session for ${groupDid} failed:`, e);
	}
}

export function groupClientMetadata() {
	return clientFor(null).metadata;
}

/** Where the person goes once the host has approved, besides the group's page: a fixed set, named
 *  in the sign-in state this site keeps, never an address from the request. `post`: the form for a
 *  new event as the group. */
export const LINK_DESTINATIONS = ['post'] as const;
export type LinkDestination = (typeof LINK_DESTINATIONS)[number];

export function linkDestination(value: unknown): LinkDestination | undefined {
	return LINK_DESTINATIONS.find((known) => known === value);
}

interface LinkState {
	groupDid: string;
	by: string;
	then?: LinkDestination;
}

function linkState(value: unknown): LinkState | null {
	if (!value || typeof value !== 'object') return null;
	const { groupDid, by, then } = value as Record<string, unknown>;
	if (typeof groupDid !== 'string' || !groupDid.startsWith('did:')) return null;
	if (typeof by !== 'string' || !by.startsWith('did:')) return null;
	const destination = linkDestination(then);
	return { groupDid, by, ...(destination ? { then: destination } : {}) };
}

/** Where to send the browser. The host signs in whoever approves, at their own PDS, and
 *  turns them away unless they hold a role in the group. The group is the request's
 *  `login_hint`, which the client takes from the account it signs in as; the host offers
 *  that group to approve. Nothing names the person to the host. */
export async function startGroupLink(
	groupDid: string,
	personDid: string,
	then?: LinkDestination
): Promise<URL> {
	const destination = linkDestination(then);
	const { url } = await clientFor(personDid).authorize({
		target: { type: 'account', identifier: groupDid as Did },
		scope: GROUP_SESSION_SCOPE,
		state: {
			groupDid,
			by: personDid,
			...(destination ? { then: destination } : {})
		} satisfies LinkState
	});
	return url;
}

export type GroupLinkResult =
	| {
			ok: true;
			groupDid: string;
			/** Where the link was started to go, with whether the approval lets atmo post events as
			 *  the group, public or members-only, as the form for a new one asks. */
			then?: LinkDestination;
			canPost?: boolean;
			/** Asked for to post, the approval let atmo do nothing for the group, so the link was
			 *  revoked and forgotten, as Unlink does. */
			dropped?: boolean;
	  }
	| {
			ok: false;
			groupDid: string | null;
			/** The group approved at the host instead of the one asked for. */
			approvedAs?: string;
			/** Only when the person signed in now is the one who started it. */
			then?: LinkDestination;
			reason: string;
	  };

/** Only the person who started the link finishes it. The state is checked against who is
 *  signed in, not the browser, so any browser signed in as them can. */
export async function finishGroupLink(
	params: URLSearchParams,
	signedInDid: string | null
): Promise<GroupLinkResult> {
	const stateId = params.get('state');
	const states = prefixedKV<string, StoredState>(env.OAUTH_SESSIONS, STATE_PREFIX);
	const stored = stateId ? await states.get(stateId) : undefined;
	const link = linkState(stored?.userState);
	if (!stateId || !link) return { ok: false, groupDid: null, reason: 'unknown or expired state' };

	if (signedInDid !== link.by) {
		// Single use, as the client's own callback would make it.
		await states.delete(stateId);
		return {
			ok: false,
			groupDid: link.groupDid,
			reason: `started by ${link.by}, finished by ${signedInDid ?? 'nobody'}`
		};
	}

	const client = clientFor(link.by);
	const store = sessionStore(link.by);
	// The callback stores the session under whichever group was approved, over any link the
	// person already has to it. A link to this group is replaced, and its grant revoked once this
	// one is in; a link to another group is put back if that group was approved instead.
	const before = new Map<string, StoredSession>();
	for (const did of await listKeys(env.OAUTH_SESSIONS, personPrefix(link.by))) {
		const stored = await store.get(did as Did);
		if (stored) before.set(did, stored);
	}
	const replaced = before.get(link.groupDid);
	const then = link.then ? { then: link.then } : {};
	let session: OAuthSession;
	try {
		({ session } = await client.callback(params));
	} catch (e) {
		return {
			ok: false,
			groupDid: link.groupDid,
			...then,
			reason: e instanceof Error ? e.message : 'failed'
		};
	}
	if (session.did !== link.groupDid) {
		const earlier = before.get(session.did);
		const fresh = earlier ? await store.get(session.did) : undefined;
		if (earlier) await store.set(session.did, earlier);
		if (fresh) await revokeReplaced(session.did, link.by, fresh);
		else if (!earlier) {
			await client.revoke(session.did).catch((e) => {
				console.error(`[groups] revoking a session for ${session.did} failed:`, e);
			});
		}
		return {
			ok: false,
			groupDid: link.groupDid,
			approvedAs: session.did,
			...then,
			reason: `${session.did} was authorized, not ${link.groupDid}`
		};
	}
	await env.OAUTH_SESSIONS.put(askedKey(link.by, link.groupDid), GROUP_SESSION_SCOPE, NOTE_TTL);
	await env.OAUTH_SESSIONS.delete(postRefusedKey(link.by, link.groupDid));
	if (replaced) await revokeReplaced(link.groupDid, link.by, replaced);
	// A group just made at the host is in its list at once.
	await forgetHeldAtGroupHost();
	if (!link.then) return { ok: true, groupDid: link.groupDid };
	// As granted at the approval, capped at the person's roles. Unread, the group's page says what
	// the link may do.
	const scope = await session.getTokenInfo(false).then(
		(token) => token.scope,
		() => null
	);
	if (scope === null) return { ok: true, groupDid: link.groupDid };
	const can = groupAbilities(scope, link.groupDid);
	const canPost = can.post || can.membersOnly;
	// A link that can neither post nor turn members-only events on is of no use, and would stay
	// approved for less once an admin lets the person's role post: they approve afresh instead.
	if (!canPost && !can.turnOnMembersOnly) {
		await unlinkGroup(link.groupDid, link.by);
		return { ok: true, groupDid: link.groupDid, then: link.then, canPost, dropped: true };
	}
	return { ok: true, groupDid: link.groupDid, then: link.then, canPost };
}

const askedKey = (personDid: string, groupDid: string) => `${ASKED_PREFIX}${personDid}/${groupDid}`;
const postRefusedKey = (personDid: string, groupDid: string) =>
	`${POST_REFUSED_PREFIX}${personDid}/${groupDid}`;

/** The host refused a public post through the person's link for their role: the link stops
 *  offering posting until it is linked again. */
export async function notePostRefused(groupDid: string, personDid: string): Promise<void> {
	await env.OAUTH_SESSIONS?.put(postRefusedKey(personDid, groupDid), '1', NOTE_TTL);
}

export async function postRefused(groupDid: string, personDid: string): Promise<boolean> {
	return (await env.OAUTH_SESSIONS?.get(postRefusedKey(personDid, groupDid), 'text')) != null;
}

/** Whether the person approved their link to the group for what this site asks for now. A link
 *  from before the asked scope last grew may be missing what approving again would bring. */
export async function linkAskedCurrentScope(groupDid: string, personDid: string): Promise<boolean> {
	const asked = await env.OAUTH_SESSIONS?.get(askedKey(personDid, groupDid), 'text');
	return asked != null && ASKED_BEFORE.has(asked);
}

export async function hasGroupSession(groupDid: string, personDid: string): Promise<boolean> {
	if (!env.OAUTH_SESSIONS) return false;
	return (await env.OAUTH_SESSIONS.get(personPrefix(personDid) + groupDid, 'text')) !== null;
}

/** The person's session as the group, or null when they have not linked it. Not refreshed
 *  here: the session refreshes its own token on first use. */
export async function groupSession(
	groupDid: string,
	personDid: string
): Promise<OAuthSession | null> {
	if (!groupSignInAvailable() || !(await hasGroupSession(groupDid, personDid))) return null;
	return clientFor(personDid).restore(groupDid as Did, { refresh: false });
}

/** Sends as the group, with one log line per write, never the token. */
export function groupHandle(session: OAuthSession, personDid: string): XrpcHandle {
	return async (pathname, init) => {
		const res = await session.handle(pathname, init);
		if ((init.method ?? 'GET').toUpperCase() !== 'GET') {
			const nsid = pathname.replace(/^\/xrpc\//, '').split('?')[0];
			console.info(`[groups] ${session.did} ${nsid} for ${personDid}: ${res.status}`);
		}
		return res;
	};
}

/** The groups the person has linked, by DID, from this site's own record of their links. */
export async function linkedGroups(personDid: string): Promise<string[]> {
	if (!groupSignInAvailable()) return [];
	return (await listKeys(env.OAUTH_SESSIONS, personPrefix(personDid))).filter((did) =>
		did.startsWith('did:')
	);
}

/** Revoked at the group's PDS when it answers; forgotten here either way. */
export async function unlinkGroup(groupDid: string, personDid: string): Promise<void> {
	try {
		await clientFor(personDid).revoke(groupDid as Did);
	} catch (e) {
		console.warn(`[groups] revoking ${personDid}'s session for ${groupDid} failed:`, e);
	} finally {
		await env.OAUTH_SESSIONS.delete(personPrefix(personDid) + groupDid);
		await env.OAUTH_SESSIONS.delete(askedKey(personDid, groupDid));
		await env.OAUTH_SESSIONS.delete(postRefusedKey(personDid, groupDid));
	}
}
