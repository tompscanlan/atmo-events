import { beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:workers';
import { GROUP_NOT_FOUND, NO_SETTINGS } from '#lib/groups/server/context.js';
import { XrpcError } from '#lib/groups/server/xrpc.js';

const mocks = vi.hoisted(() => ({
	groupView: vi.fn(),
	requireGroupWriter: vi.fn(),
	readGroupSettings: vi.fn()
}));
vi.mock('#lib/groups/server/context.js', async (importActual) => ({
	...(await importActual<typeof import('#lib/groups/server/context.js')>()),
	groupView: mocks.groupView,
	requireGroupWriter: mocks.requireGroupWriter
}));
vi.mock('#lib/groups/server/settings.js', () => ({ readGroupSettings: mocks.readGroupSettings }));

import { load } from './+page.server';

const GROUP = 'did:plc:group';
const request = () =>
	({
		params: { actor: GROUP },
		locals: { did: 'did:plc:alice' },
		setHeaders: vi.fn()
	}) as never;

const linked = (settings: boolean) => ({
	did: GROUP,
	name: 'Night Riders',
	avatar: `/groups/${GROUP}/picture/bafkreigh2akiscaildcqabsyg3dfr6chu3fgpregiymsck7e7aqa4s52zy`,
	linked: {
		meta: { profile: null, public: true },
		listed: true,
		can: { post: true, settings }
	}
});

const SETTINGS = {
	name: 'Night Riders',
	description: null,
	website: null,
	joinPolicy: 'approval',
	public: true,
	picture: true
};

beforeEach(() => {
	vi.resetAllMocks();
	Object.assign(env, { GROUP_HOST_URL: 'https://host.example' });
	mocks.requireGroupWriter.mockResolvedValue({ did: GROUP, handle: vi.fn() });
	mocks.readGroupSettings.mockResolvedValue(SETTINGS);
});

describe("a group's settings page", () => {
	it('starts from the settings and the picture as they are, for a link that may change them', async () => {
		mocks.groupView.mockResolvedValue(linked(true));
		expect(await load(request())).toMatchObject({
			group: { did: GROUP, name: 'Night Riders', avatar: linked(true).avatar },
			settings: SETTINGS
		});
	});

	it("says so for a link whose roles don't let it", async () => {
		mocks.groupView.mockResolvedValue(linked(false));
		await expect(load(request())).rejects.toMatchObject({
			status: 403,
			body: { message: NO_SETTINGS }
		});
		expect(mocks.readGroupSettings).not.toHaveBeenCalled();
	});

	it('is the 404 of a group that does not exist, without a working link', async () => {
		mocks.groupView.mockResolvedValue({ ...linked(true), linked: null });
		await expect(load(request())).rejects.toMatchObject({
			status: 404,
			body: { message: GROUP_NOT_FOUND }
		});
		expect(mocks.readGroupSettings).not.toHaveBeenCalled();
	});

	it('says so, rather than failing, when the host refuses the read', async () => {
		mocks.groupView.mockResolvedValue(linked(true));
		mocks.readGroupSettings.mockRejectedValue(
			new XrpcError('com.atproto.space.getDelegationToken', 403, 'NotAuthorized')
		);
		await expect(load(request())).rejects.toMatchObject({
			status: 403,
			body: { message: NO_SETTINGS }
		});
	});
});
