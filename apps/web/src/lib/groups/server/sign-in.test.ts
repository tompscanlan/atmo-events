import { beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:workers';
import type { OAuthClientOptions, StoredState } from '@atcute/oauth-node-client';
import { memoryKV, type MemoryKV } from './__fixtures__/kv';
import { CALENDAR_MANAGE_SCOPE_BEFORE } from '../scopes';

const mocks = vi.hoisted(() => ({
	networkFetch: vi.fn<typeof fetch>(),
	/** What each client built from now on answers a revoke with. */
	revoke: vi.fn(),
	built: [] as Array<{
		options: OAuthClientOptions;
		client: Record<string, ReturnType<typeof vi.fn>>;
	}>
}));

vi.mock('@atcute/oauth-node-client', async (importActual) => {
	const actual = await importActual<typeof import('@atcute/oauth-node-client')>();
	class OAuthClient {
		metadata: unknown;
		authorize = vi.fn(async () => ({
			url: new URL('https://host.example/oauth/authorize?request_uri=x'),
			stateId: 's1'
		}));
		callback = vi.fn();
		restore = vi.fn();
		revoke = vi.fn((did: string) => mocks.revoke(did));
		constructor(options: OAuthClientOptions) {
			this.metadata = { ...options.metadata, token_endpoint_auth_method: 'private_key_jwt' };
			mocks.built.push({ options, client: this as never });
		}
	}
	return { ...actual, OAuthClient };
});
vi.mock('#lib/atproto/server/oauth.js', () => ({
	oauthRequestLock: (_name: string, operation: () => unknown) => operation()
}));
vi.mock('#lib/atproto/network.js', () => ({
	atprotoNetwork: () => ({ fetch: mocks.networkFetch, isolated: false, assertUrl: () => {} })
}));
vi.mock('@svelte-atproto/oauth/network', () => ({ createActorResolver: () => ({}) }));

import {
	finishGroupLink,
	GROUP_SESSION_SCOPE,
	groupClientMetadata,
	groupHandle,
	groupSession,
	groupSignInAvailable,
	linkAskedCurrentScope,
	linkedGroups,
	notePostRefused,
	postRefused,
	startGroupLink,
	unlinkGroup
} from './sign-in';

const ALICE = 'did:plc:alice';
const BOB = 'did:plc:bob';
const GROUP = 'did:plc:group';

let sessions: MemoryKV;
let states: MemoryKV;

/** Each test has its own KV, so the clients it builds are its own; the last is the newest. */
function latest() {
	return mocks.built.at(-1)!;
}

async function storedState(id: string, userState: unknown) {
	const state = { userState, expiresAt: Date.now() + 60_000 } as unknown as StoredState;
	await sessions.put(`group:state:${id}`, JSON.stringify(state));
}

beforeEach(() => {
	mocks.built.length = 0;
	sessions = memoryKV();
	states = memoryKV();
	Object.assign(env, {
		OAUTH_PUBLIC_URL: 'https://atmo.example',
		CLIENT_ASSERTION_KEY: JSON.stringify({ kty: 'EC', kid: 'k' }),
		OAUTH_SESSIONS: sessions,
		OAUTH_STATES: states,
		GROUP_HOST_URL: 'https://host.example'
	});
});

describe('availability', () => {
	it.each(['OAUTH_PUBLIC_URL', 'CLIENT_ASSERTION_KEY', 'OAUTH_SESSIONS', 'GROUP_HOST_URL'])(
		'is off without %s',
		(name) => {
			Reflect.deleteProperty(env, name);
			expect(groupSignInAvailable()).toBe(false);
		}
	);

	it('is on with groups turned on and no group host preferred', () => {
		Reflect.deleteProperty(env, 'GROUP_HOST_URL');
		Object.assign(env, { GROUPS: 'true' });
		expect(groupSignInAvailable()).toBe(true);
		Reflect.deleteProperty(env, 'GROUPS');
	});
});

describe('the group client', () => {
	it("is its own client, sharing only the library key, named with the web manifest's name and icon", () => {
		groupClientMetadata();
		expect(latest().options.metadata).toEqual({
			client_id: 'https://atmo.example/oauth/group/client-metadata.json',
			redirect_uris: ['https://atmo.example/oauth/group/callback'],
			jwks_uri: 'https://atmo.example/oauth/jwks.json',
			scope: GROUP_SESSION_SCOPE,
			client_name: 'atmo.rsvp',
			logo_uri: 'https://atmo.example/icon-192.png'
		});
		expect((latest().options as { keyset?: unknown }).keyset).toEqual([{ kty: 'EC', kid: 'k' }]);
	});

	it('takes the public address as an origin, as the library does', () => {
		Object.assign(env, { OAUTH_PUBLIC_URL: 'https://atmo.example/' });
		expect(groupClientMetadata()).toMatchObject({
			client_id: 'https://atmo.example/oauth/group/client-metadata.json',
			redirect_uris: ['https://atmo.example/oauth/group/callback'],
			jwks_uri: 'https://atmo.example/oauth/jwks.json',
			logo_uri: 'https://atmo.example/icon-192.png'
		});
	});

	it('waits on the group host at most the time limit', async () => {
		groupClientMetadata();
		const send = latest().options.fetch;
		expect(send).toEqual(expect.any(Function));
		const limit = new AbortController();
		const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(limit.signal);
		try {
			mocks.networkFetch.mockImplementation(
				(_input, init) =>
					new Promise((_resolve, reject) => {
						const signal = init?.signal;
						if (signal?.aborted) reject(signal.reason);
						signal?.addEventListener('abort', () => reject(signal.reason));
					})
			);
			const pending = send!('https://host.example/oauth/par', { method: 'POST' });
			limit.abort(new DOMException('The operation timed out.', 'TimeoutError'));
			await expect(pending).rejects.toMatchObject({ name: 'TimeoutError' });
		} finally {
			timeout.mockRestore();
		}
	});

	// The host's approval page lists one row per space type, owner and key, keyed by type and owner
	// alone: a space asked for once with its key and once without makes two rows with one key, and
	// the page fails for anyone whose roles keep both. The calendar scopes name none, since the
	// group's calendar may be one another app made under a key of its own.
	it('names the same key in every scope for one space', () => {
		const keys = new Map<string, Set<string | null>>();
		const asked = GROUP_SESSION_SCOPE.split(' ');
		for (const token of asked.filter((t) => t.startsWith('space:'))) {
			const at = token.indexOf('?');
			const params = new URLSearchParams(at === -1 ? '' : token.slice(at + 1));
			const space = `${token.slice(0, at === -1 ? undefined : at)} ${params.get('authority')}`;
			if (!keys.has(space)) keys.set(space, new Set());
			keys.get(space)!.add(params.get('skey'));
		}
		expect(keys.size).toBeGreaterThan(1);
		const calendar = 'space:community.lexicon.calendar.collection self';
		for (const [space, skeys] of keys) {
			expect([space, [...skeys]]).toEqual([space, [space === calendar ? null : 'self']]);
		}
		expect(keys.has(calendar)).toBe(true);
	});

	it('keeps sign-in state under its prefix in OAUTH_SESSIONS, never in the library store', async () => {
		await startGroupLink(GROUP, ALICE);
		const { options } = latest();

		await options.stores.states.set('s1', { issuer: 'x' } as unknown as StoredState);
		expect(sessions.keys()).toEqual(['group:state:s1']);
		expect(sessions.ttlOf('group:state:s1')).toBe(600);
		expect(states.keys()).toEqual([]);
	});

	it("files each person's sessions under that person", async () => {
		await startGroupLink(GROUP, ALICE);
		await latest().options.stores.sessions.set(GROUP as never, {} as never);
		expect(sessions.keys()).toEqual([`group:session:${ALICE}/${GROUP}`]);
	});

	it('keeps each session as long as the group host keeps its grant unused, from each refresh', async () => {
		await startGroupLink(GROUP, ALICE);
		await latest().options.stores.sessions.set(GROUP as never, {} as never);
		expect(sessions.ttlOf(`group:session:${ALICE}/${GROUP}`)).toBe(90 * 86_400);
	});

	it("lets the notes kept beside a link end as the link's session would", async () => {
		await storedState('s1', { groupDid: GROUP, by: ALICE });
		await startGroupLink(GROUP, ALICE);
		latest().client.callback.mockResolvedValue({ session: { did: GROUP }, state: null });
		await finishGroupLink(new URLSearchParams({ state: 's1', code: 'c', iss: 'x' }), ALICE);
		await notePostRefused(GROUP, ALICE);
		expect(sessions.ttlOf(`group:asked:${ALICE}/${GROUP}`)).toBe(90 * 86_400);
		expect(sessions.ttlOf(`group:post-refused:${ALICE}/${GROUP}`)).toBe(90 * 86_400);
	});

	it('renews the note of what a link was approved for at each refresh of its session', async () => {
		await sessions.put(`group:asked:${ALICE}/${GROUP}`, GROUP_SESSION_SCOPE);
		expect(sessions.ttlOf(`group:asked:${ALICE}/${GROUP}`)).toBeUndefined();
		await startGroupLink(GROUP, ALICE);
		await latest().options.stores.sessions.set(GROUP as never, {} as never);
		expect(await sessions.get(`group:asked:${ALICE}/${GROUP}`, 'text')).toBe(GROUP_SESSION_SCOPE);
		expect(sessions.ttlOf(`group:asked:${ALICE}/${GROUP}`)).toBe(90 * 86_400);
	});
});

describe('startGroupLink', () => {
	it('authorizes as the group, which the host gets as the login hint, and notes who started it', async () => {
		const url = await startGroupLink(GROUP, ALICE);
		const { client } = latest();

		expect(client.authorize).toHaveBeenCalledWith(
			expect.objectContaining({
				target: { type: 'account', identifier: GROUP },
				scope: GROUP_SESSION_SCOPE,
				state: { groupDid: GROUP, by: ALICE }
			})
		);
		// The client's own authorization URL, with nothing added: the host keeps no other hint.
		expect(url.toString()).toBe('https://host.example/oauth/authorize?request_uri=x');
	});

	it('notes where to go once approved, from a fixed set only', async () => {
		await startGroupLink(GROUP, ALICE, 'post');
		expect(latest().client.authorize).toHaveBeenCalledWith(
			expect.objectContaining({ state: { groupDid: GROUP, by: ALICE, then: 'post' } })
		);
		await startGroupLink(GROUP, ALICE, 'https://elsewhere.example/' as never);
		expect(latest().client.authorize).toHaveBeenLastCalledWith(
			expect.objectContaining({ state: { groupDid: GROUP, by: ALICE } })
		);
	});
});

describe('finishing a link started to post', () => {
	const params = (state: string) => new URLSearchParams({ state, code: 'c', iss: 'x' });
	/** The host approves for `scope`, and the client stores the session, as its callback does. */
	const approved = (scope: string) => {
		const { client, options } = latest();
		client.callback.mockImplementation(async () => {
			await options.stores.sessions.set(GROUP as never, {} as never);
			return { session: { did: GROUP, getTokenInfo: vi.fn(async () => ({ scope })) }, state: null };
		});
	};
	const NO_POSTING_SCOPE = `atproto space:org.atgrp.meta?authority=${GROUP}&skey=self&action=read`;

	it('says where to go and whether the approval lets atmo post events as the group', async () => {
		await storedState('s1', { groupDid: GROUP, by: ALICE, then: 'post' });
		await startGroupLink(GROUP, ALICE);
		approved(GROUP_SESSION_SCOPE);
		expect(await finishGroupLink(params('s1'), ALICE)).toEqual({
			ok: true,
			groupDid: GROUP,
			then: 'post',
			canPost: true
		});

		await storedState('s2', { groupDid: GROUP, by: ALICE, then: 'post' });
		approved(NO_POSTING_SCOPE);
		expect(await finishGroupLink(params('s2'), ALICE)).toMatchObject({
			ok: true,
			groupDid: GROUP,
			then: 'post',
			canPost: false
		});
	});

	it('keeps no link that lets atmo do nothing for the group: revokes it at the host and forgets it', async () => {
		await storedState('s1', { groupDid: GROUP, by: ALICE, then: 'post' });
		await startGroupLink(GROUP, ALICE);
		approved(NO_POSTING_SCOPE);
		expect(await finishGroupLink(params('s1'), ALICE)).toEqual({
			ok: true,
			groupDid: GROUP,
			then: 'post',
			canPost: false,
			dropped: true
		});
		expect(mocks.revoke).toHaveBeenCalledWith(GROUP);
		expect(sessions.keys().filter((key) => !key.startsWith('group:state:'))).toEqual([]);
		expect(await linkedGroups(ALICE)).toEqual([]);
	});

	it('keeps a link that cannot post but may turn members-only events on', async () => {
		await storedState('s1', { groupDid: GROUP, by: ALICE, then: 'post' });
		await startGroupLink(GROUP, ALICE);
		approved(`atproto ${CALENDAR_MANAGE_SCOPE_BEFORE}`);
		expect(await finishGroupLink(params('s1'), ALICE)).toEqual({
			ok: true,
			groupDid: GROUP,
			then: 'post',
			canPost: false
		});
		expect(mocks.revoke).not.toHaveBeenCalled();
		expect(await linkedGroups(ALICE)).toEqual([GROUP]);
	});

	it('keeps a link that cannot post when it was not asked for to post', async () => {
		await storedState('s1', { groupDid: GROUP, by: ALICE });
		await startGroupLink(GROUP, ALICE);
		approved(NO_POSTING_SCOPE);
		await finishGroupLink(params('s1'), ALICE);
		expect(await linkedGroups(ALICE)).toEqual([GROUP]);
	});

	it('takes no destination it does not know from the stored state', async () => {
		await storedState('s1', { groupDid: GROUP, by: ALICE, then: '//elsewhere.example' });
		await startGroupLink(GROUP, ALICE);
		approved(GROUP_SESSION_SCOPE);
		expect(await finishGroupLink(params('s1'), ALICE)).toEqual({ ok: true, groupDid: GROUP });
	});

	it('says where to go after a refusal only to the person who started it', async () => {
		await storedState('s1', { groupDid: GROUP, by: ALICE, then: 'post' });
		await startGroupLink(GROUP, ALICE);
		latest().client.callback.mockRejectedValue(new Error('access_denied'));
		expect(await finishGroupLink(params('s1'), ALICE)).toMatchObject({ ok: false, then: 'post' });

		await storedState('s2', { groupDid: GROUP, by: ALICE, then: 'post' });
		expect(await finishGroupLink(params('s2'), BOB)).not.toHaveProperty('then');
	});
});

describe('finishGroupLink', () => {
	const params = (state: string) => new URLSearchParams({ state, code: 'c', iss: 'x' });

	it('refuses a state it does not know', async () => {
		expect(await finishGroupLink(params('nope'), ALICE)).toMatchObject({
			ok: false,
			groupDid: null
		});
	});

	it('refuses a browser signed in as someone else, and spends the state', async () => {
		await storedState('s1', { groupDid: GROUP, by: ALICE });
		expect(await finishGroupLink(params('s1'), BOB)).toMatchObject({ ok: false, groupDid: GROUP });
		expect(sessions.keys()).toEqual([]);
		expect(mocks.built.every(({ client }) => client.callback.mock.calls.length === 0)).toBe(true);
	});

	it('revokes a session that is not the group', async () => {
		await storedState('s1', { groupDid: GROUP, by: ALICE });
		await startGroupLink(GROUP, ALICE);
		const { client } = latest();
		client.callback.mockResolvedValue({ session: { did: 'did:plc:other' }, state: null });
		client.revoke.mockResolvedValue(undefined);

		expect(await finishGroupLink(params('s1'), ALICE)).toMatchObject({ ok: false });
		expect(client.revoke).toHaveBeenCalledWith('did:plc:other');
	});

	it('keeps a link to the group approved instead, and revokes only the new grant', async () => {
		const OTHER = 'did:plc:other';
		const old = { tokenSet: { access_token: 'old' } };
		await sessions.put(`group:session:${ALICE}/${OTHER}`, JSON.stringify(old));
		await sessions.put(`group:asked:${ALICE}/${OTHER}`, GROUP_SESSION_SCOPE);
		await storedState('s1', { groupDid: GROUP, by: ALICE });
		await startGroupLink(GROUP, ALICE);
		const linking = latest();
		linking.client.callback.mockImplementation(async () => {
			// The library stores the new session over the old one.
			await sessions.put(`group:session:${ALICE}/${OTHER}`, JSON.stringify({ new: true }));
			return { session: { did: OTHER }, state: null };
		});

		expect(await finishGroupLink(params('s1'), ALICE)).toMatchObject({
			ok: false,
			groupDid: GROUP,
			approvedAs: OTHER
		});
		const revoking = latest();
		expect(revoking).not.toBe(linking);
		expect(revoking.client.revoke).toHaveBeenCalledWith(OTHER);
		expect(await revoking.options.stores.sessions.get(OTHER as never)).toEqual({ new: true });
		expect(linking.client.revoke).not.toHaveBeenCalled();
		expect(await sessions.get(`group:session:${ALICE}/${OTHER}`, 'json')).toEqual(old);
		expect(await linkedGroups(ALICE)).toEqual([OTHER]);
	});

	it('reports a refusal at the host as a failed link', async () => {
		await storedState('s1', { groupDid: GROUP, by: ALICE });
		await startGroupLink(GROUP, ALICE);
		latest().client.callback.mockRejectedValue(new Error('access_denied'));
		expect(await finishGroupLink(params('s1'), ALICE)).toMatchObject({
			ok: false,
			groupDid: GROUP
		});
	});

	it('links the group for the person who started it', async () => {
		await storedState('s1', { groupDid: GROUP, by: ALICE });
		await startGroupLink(GROUP, ALICE);
		latest().client.callback.mockResolvedValue({ session: { did: GROUP }, state: null });
		expect(await finishGroupLink(params('s1'), ALICE)).toEqual({ ok: true, groupDid: GROUP });
	});

	it('revokes the link it replaces, through a client that holds only that one', async () => {
		const old = { tokenSet: { access_token: 'old' } };
		await sessions.put(`group:session:${ALICE}/${GROUP}`, JSON.stringify(old));
		await storedState('s1', { groupDid: GROUP, by: ALICE });
		await startGroupLink(GROUP, ALICE);
		const linking = latest();
		linking.client.callback.mockImplementation(async () => {
			// The library stores the new session over the old one.
			await sessions.put(`group:session:${ALICE}/${GROUP}`, JSON.stringify({ new: true }));
			return { session: { did: GROUP }, state: null };
		});
		expect(await finishGroupLink(params('s1'), ALICE)).toEqual({ ok: true, groupDid: GROUP });

		const revoking = latest();
		expect(revoking).not.toBe(linking);
		expect(revoking.client.revoke).toHaveBeenCalledWith(GROUP);
		expect(await revoking.options.stores.sessions.get(GROUP as never)).toEqual(old);
		expect(linking.client.revoke).not.toHaveBeenCalled();
		expect(await sessions.get(`group:session:${ALICE}/${GROUP}`, 'json')).toEqual({ new: true });
	});

	it('keeps the new link when revoking the one it replaced fails', async () => {
		vi.spyOn(console, 'warn').mockImplementation(() => {});
		await sessions.put(`group:session:${ALICE}/${GROUP}`, '{}');
		await storedState('s1', { groupDid: GROUP, by: ALICE });
		await startGroupLink(GROUP, ALICE);
		latest().client.callback.mockResolvedValue({ session: { did: GROUP }, state: null });
		mocks.revoke.mockRejectedValueOnce(new Error('offline'));
		expect(await finishGroupLink(params('s1'), ALICE)).toEqual({ ok: true, groupDid: GROUP });
		expect(latest().client.revoke).toHaveBeenCalledWith(GROUP);
		expect(console.warn).toHaveBeenCalled();
	});

	it('revokes nothing on a first link, nor when the link fails', async () => {
		await storedState('s1', { groupDid: GROUP, by: ALICE });
		await startGroupLink(GROUP, ALICE);
		latest().client.callback.mockResolvedValue({ session: { did: GROUP }, state: null });
		await finishGroupLink(params('s1'), ALICE);
		expect(mocks.built).toHaveLength(1);

		await sessions.put(`group:session:${ALICE}/${GROUP}`, '{}');
		await storedState('s2', { groupDid: GROUP, by: ALICE });
		latest().client.callback.mockRejectedValue(new Error('access_denied'));
		await finishGroupLink(params('s2'), ALICE);
		expect(mocks.built).toHaveLength(1);
	});

	it('notes what the link was approved for, so a link from before the ask grew can be told', async () => {
		expect(await linkAskedCurrentScope(GROUP, ALICE)).toBe(false);
		await storedState('s1', { groupDid: GROUP, by: ALICE });
		await startGroupLink(GROUP, ALICE);
		latest().client.callback.mockResolvedValue({ session: { did: GROUP }, state: null });
		await finishGroupLink(params('s1'), ALICE);
		expect(await sessions.get(`group:asked:${ALICE}/${GROUP}`, 'text')).toBe(GROUP_SESSION_SCOPE);
		expect(await linkAskedCurrentScope(GROUP, ALICE)).toBe(true);
		expect(await linkAskedCurrentScope(GROUP, BOB)).toBe(false);
		await sessions.put(`group:asked:${ALICE}/${GROUP}`, 'atproto');
		expect(await linkAskedCurrentScope(GROUP, ALICE)).toBe(false);
		// Asked before the read of the group's index of its spaces named no collection: the same ask.
		const before = GROUP_SESSION_SCOPE.replace(
			'space:org.atgrp.members?authority=self&skey=self&action=read',
			'space:org.atgrp.members?authority=self&skey=self&collection=org.atgrp.space&action=read'
		);
		expect(before).not.toBe(GROUP_SESSION_SCOPE);
		await sessions.put(`group:asked:${ALICE}/${GROUP}`, before);
		expect(await linkAskedCurrentScope(GROUP, ALICE)).toBe(true);
		// And before making the calendar space named `read`, with or without the change above.
		const manageBefore = 'space:community.lexicon.calendar.collection?authority=self&manage=create';
		const manageNow =
			'space:community.lexicon.calendar.collection?authority=self&action=read&manage=create';
		for (const asked of [before, GROUP_SESSION_SCOPE]) {
			const older = asked.replace(manageNow, manageBefore);
			expect(older).not.toBe(asked);
			await sessions.put(`group:asked:${ALICE}/${GROUP}`, older);
			expect(await linkAskedCurrentScope(GROUP, ALICE)).toBe(true);
		}
	});
});

describe('linked groups', () => {
	it("lists only the person's own links", async () => {
		await sessions.put(`group:session:${ALICE}/${GROUP}`, '{}');
		await sessions.put(`group:session:${BOB}/did:plc:other`, '{}');
		await sessions.put('group:state:s1', '{}');
		expect(await linkedGroups(ALICE)).toEqual([GROUP]);
		expect(await linkedGroups(BOB)).toEqual(['did:plc:other']);
	});

	it('remember a post the host refused for the role until the group is linked again or unlinked', async () => {
		expect(await postRefused(GROUP, ALICE)).toBe(false);
		await notePostRefused(GROUP, ALICE);
		expect(await postRefused(GROUP, ALICE)).toBe(true);
		expect(await postRefused(GROUP, BOB)).toBe(false);

		await storedState('s1', { groupDid: GROUP, by: ALICE });
		await startGroupLink(GROUP, ALICE);
		latest().client.callback.mockResolvedValue({ session: { did: GROUP }, state: null });
		await finishGroupLink(new URLSearchParams({ state: 's1', code: 'c', iss: 'x' }), ALICE);
		expect(await postRefused(GROUP, ALICE)).toBe(false);

		await notePostRefused(GROUP, ALICE);
		await unlinkGroup(GROUP, ALICE);
		expect(await postRefused(GROUP, ALICE)).toBe(false);
	});

	it('lets the person link the group again after unlinking it, and post as the group through it', async () => {
		/** Approves at the host: the library stores the session under the group, as it does. */
		async function link(state: string) {
			await storedState(state, { groupDid: GROUP, by: ALICE });
			await startGroupLink(GROUP, ALICE);
			latest().client.callback.mockImplementation(async () => {
				await sessions.put(`group:session:${ALICE}/${GROUP}`, JSON.stringify({ state }));
				return { session: { did: GROUP }, state: null };
			});
			const params = new URLSearchParams({ state, code: 'c', iss: 'x' });
			expect(await finishGroupLink(params, ALICE)).toEqual({ ok: true, groupDid: GROUP });
		}

		await link('s1');
		await unlinkGroup(GROUP, ALICE);
		expect(latest().client.revoke).toHaveBeenCalledWith(GROUP);
		expect(await linkedGroups(ALICE)).toEqual([]);
		expect(await groupSession(GROUP, ALICE)).toBeNull();

		await link('s2');
		expect(await linkedGroups(ALICE)).toEqual([GROUP]);
		expect(await linkAskedCurrentScope(GROUP, ALICE)).toBe(true);
		expect(await postRefused(GROUP, ALICE)).toBe(false);
		const posted = new Response('{}', { status: 200 });
		const restored = { did: GROUP, handle: vi.fn(async () => posted) };
		latest().client.restore.mockResolvedValue(restored);
		const session = await groupSession(GROUP, ALICE);
		expect(latest().client.restore).toHaveBeenCalledWith(GROUP, { refresh: false });
		const init = { method: 'POST', body: '{}' };
		const send = groupHandle(session as never, ALICE);
		expect(await send('/xrpc/com.atproto.repo.createRecord', init)).toBe(posted);
		expect(restored.handle).toHaveBeenCalledWith('/xrpc/com.atproto.repo.createRecord', init);
	});

	it('forgets a link even when the PDS cannot revoke it', async () => {
		await sessions.put(`group:session:${ALICE}/${GROUP}`, '{}');
		await sessions.put(`group:asked:${ALICE}/${GROUP}`, GROUP_SESSION_SCOPE);
		await startGroupLink(GROUP, ALICE);
		latest().client.revoke.mockRejectedValue(new Error('offline'));
		await unlinkGroup(GROUP, ALICE);
		expect(sessions.keys()).toEqual([]);
	});
});
