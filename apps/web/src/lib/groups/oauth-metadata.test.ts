import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AtprotoAuthConfig } from '@svelte-atproto/oauth/server';
import { scopes } from '#lib/atproto/settings.js';
import { BETA_SCOPE } from '#lib/private-events/beta.js';
import { GUEST_SCOPE, HOST_SCOPES } from '#lib/private-events/scopes.js';

const mocks = vi.hoisted(() => ({
	create: vi.fn<(config: AtprotoAuthConfig) => unknown>(() => ({ api: {}, handlers: {} }))
}));
vi.mock('@svelte-atproto/oauth/server', () => ({ createAtprotoAuth: mocks.create }));

/** The scope a person's client metadata declares, with these settings. */
async function declared(settings: { groupHost?: string; groups?: string; privateEvents?: string }) {
	// A fresh module each time: the auth is made once per isolate.
	vi.resetModules();
	mocks.create.mockClear();
	const { env } = await import('cloudflare:workers');
	Object.assign(env, {
		OAUTH_PUBLIC_URL: 'https://atmo.example',
		COOKIE_SECRET: 'secret',
		CLIENT_ASSERTION_KEY: 'private-key',
		GROUP_HOST_URL: settings.groupHost,
		GROUPS: settings.groups,
		PRIVATE_EVENTS: settings.privateEvents
	});
	const { getAuth } = await import('#lib/atproto/server/oauth.js');
	getAuth();
	return (mocks.create.mock.calls[0][0] as AtprotoAuthConfig).scope;
}

afterEach(async () => {
	const { env } = await import('cloudflare:workers');
	Reflect.deleteProperty(env, 'GROUP_HOST_URL');
	Reflect.deleteProperty(env, 'GROUPS');
	Reflect.deleteProperty(env, 'PRIVATE_EVENTS');
});

describe("a person's sign-in permissions, with groups", () => {
	it("are exactly main's with groups off, as a blank group host leaves them", async () => {
		expect(await declared({})).toEqual(scopes);
		expect(await declared({ groupHost: '  ' })).toEqual(scopes);
		expect(await declared({ privateEvents: 'true' })).toEqual([
			...scopes,
			...HOST_SCOPES,
			BETA_SCOPE
		]);
	});

	it('add joining, "your groups" and the guest scope with groups on', async () => {
		const groups = [
			'space:org.atgrp.meta?authority=*&skey=self&action=read',
			'space:org.atgrp.members?authority=*&skey=self&collection=org.atgrp.confirmation&action=read&action=create&action=delete',
			'rpc?lxm=org.atgrp.requestJoin&lxm=org.atgrp.cancelJoinRequest&lxm=org.atgrp.leaveGroup&aud=*',
			'rpc:org.atgrp.internal.getActorGroups?aud=*',
			'rpc:org.atgrp.internal.getJoinRequest?aud=*',
			'space:org.atgrp.members?authority=*&action=read_self'
		];
		expect(await declared({ groupHost: 'https://host.example' })).toEqual([
			...scopes,
			...groups,
			GUEST_SCOPE
		]);
		// The same with groups turned on and no group host named.
		expect(await declared({ groups: 'true' })).toEqual([...scopes, ...groups, GUEST_SCOPE]);
		// Private events declare the guest scope already, and it is declared once.
		expect(await declared({ groupHost: 'https://host.example', privateEvents: 'true' })).toEqual([
			...scopes,
			...HOST_SCOPES,
			BETA_SCOPE,
			...groups
		]);
	});
});
