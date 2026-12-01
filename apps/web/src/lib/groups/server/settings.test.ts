import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeKemHost } from '#lib/spaces/server/__fixtures__/space-mac-host.js';
import type { SpaceHosts } from '#lib/spaces/server/space-credential.js';
import type { XrpcHandle } from './xrpc';

const mocks = vi.hoisted(() => ({
	networkFetch: vi.fn<typeof fetch>(),
	notifyIndex: vi.fn(),
	repoHasDeclaration: vi.fn(),
	storeCachedProfile: vi.fn()
}));
vi.mock('#lib/atproto/network.js', () => ({
	atprotoNetwork: () => ({
		fetch: (input: RequestInfo | URL, init?: RequestInit) => mocks.networkFetch(input, init),
		isolated: false,
		assertUrl: () => {}
	})
}));
vi.mock('./group', async (importOriginal) => ({
	parseGroupProfile: (await importOriginal<typeof import('./group')>()).parseGroupProfile,
	notifyIndex: mocks.notifyIndex,
	repoHasDeclaration: mocks.repoHasDeclaration,
	storeCachedProfile: mocks.storeCachedProfile
}));

import {
	parseGroupSettings,
	readGroupSettings,
	saveGroupSettings,
	type GroupSettings
} from './settings';

const GROUP = 'did:plc:group';
const META = `at:space/${GROUP}/org.atgrp.meta/self`;
const kem = await fakeKemHost();
const hosts: SpaceHosts = {
	repoHost: async () => 'https://host.example',
	kemKey: async () => kem.did
};
const GRANTS = [
	{ role: 'member', read: true },
	{ role: 'admin', read: true }
];

/** The group's meta space at its host, read with a credential; and what was written as the group,
 *  in order, as `[nsid, body]`, a picture's upload as its type. */
function group(
	records: { about?: object; config?: object; publicRead?: boolean },
	refused: string | null = null
) {
	const values: Record<string, unknown> = {
		'org.atgrp.about': records.about,
		'org.atgrp.config': records.config,
		'com.atproto.space.policy': {
			$type: 'com.atproto.space.policy',
			policy: {
				$type: 'org.atgrp.policy',
				grants: GRANTS,
				...(records.publicRead ? { publicRead: true } : {})
			}
		}
	};
	const writes: [string, Record<string, unknown>][] = [];
	const handle = vi.fn<XrpcHandle>(async (pathname, init) => {
		if (pathname.startsWith('/xrpc/com.atproto.space.getDelegationToken')) {
			return Response.json({ token: 'delegation' });
		}
		const nsid = pathname.replace('/xrpc/', '');
		if (nsid === refused) return Response.json({ error: 'InvalidRequest' }, { status: 400 });
		if (init.body instanceof Blob) {
			writes.push([nsid, { type: init.body.type }]);
			return Response.json({ blob: UPLOADED });
		}
		writes.push([nsid, JSON.parse(String(init.body))]);
		return Response.json({});
	});
	mocks.networkFetch.mockImplementation(async (input, init) => {
		const url = new URL(String(input));
		if (url.pathname.endsWith('authorizeSpaceSync')) return Response.json({ credential: 'c' });
		const q = url.searchParams;
		const value = values[q.get('collection')!];
		if (!value) return Response.json({ error: 'RecordNotFound' }, { status: 400 });
		const uri = `${q.get('space')}/${q.get('repo')}/${q.get('collection')}/${q.get('rkey')}`;
		const answered = await kem.recordAnswer(new Headers(init?.headers), { uri, cid: 'b', value });
		return Response.json({ uri, cid: answered.cid, value }, { headers: answered.headers });
	});
	return { writer: { did: GROUP, handle, spaces: hosts }, writes };
}

const UPLOADED = {
	$type: 'blob',
	ref: { $link: 'bafkreigh2akiscaildcqabsyg3dfr6chu3fgpregiymsck7e7aqa4s52zy' },
	mimeType: 'image/png',
	size: 120
};

const SETTINGS: GroupSettings = {
	name: 'Night Riders',
	description: 'We ride at night.',
	website: 'https://riders.example/',
	joinPolicy: 'open',
	public: true
};

beforeEach(() => {
	vi.resetAllMocks();
	mocks.storeCachedProfile.mockResolvedValue(undefined);
});

describe('parseGroupSettings', () => {
	const form = { ...SETTINGS, description: '', website: '' };

	it('reads empty fields as none', () => {
		expect(parseGroupSettings(form)).toMatchObject({ description: null, website: null });
	});

	it('reads an empty join policy as the one the group has, to keep', () => {
		expect(parseGroupSettings({ ...form, joinPolicy: '' })).toMatchObject({ joinPolicy: null });
	});

	it.each([
		['no name', { name: '' }],
		['a website that is not http', { website: 'ftp://riders.example' }],
		['a website that is no URL', { website: 'riders' }],
		['a join policy the spec does not name', { joinPolicy: 'closed' }]
	])('is refused with %s', (_why, change) => {
		expect(parseGroupSettings({ ...form, ...change })).toBeNull();
	});
});

describe('reading the settings', () => {
	it('reads the about record, the config and the policy with a credential', async () => {
		const { writer } = group({
			about: { displayName: 'Riders', website: 'https://riders.example/' },
			config: { joinPolicy: 'invite' },
			publicRead: true
		});
		mocks.repoHasDeclaration.mockResolvedValue(true);
		expect(await readGroupSettings(writer)).toEqual({
			name: 'Riders',
			description: null,
			website: 'https://riders.example/',
			joinPolicy: 'invite',
			public: true,
			picture: false
		});
	});

	it('reads a join policy this site does not know as one to keep, and a policy without publicRead as private', async () => {
		const { writer } = group({ about: { displayName: 'Riders' }, config: { joinPolicy: 'x' } });
		mocks.repoHasDeclaration.mockResolvedValue(true);
		expect(await readGroupSettings(writer)).toMatchObject({
			joinPolicy: null,
			public: false
		});
	});

	it('reads a group with no join policy as the host does, approval', async () => {
		const { writer } = group({ about: { displayName: 'Riders' }, config: {} });
		mocks.repoHasDeclaration.mockResolvedValue(false);
		expect(await readGroupSettings(writer)).toMatchObject({ joinPolicy: 'approval' });
	});
});

describe('saving the settings of a group whose join policy this site does not know', () => {
	it('keeps that policy, and writes the rest', async () => {
		const { writer, writes } = group({
			about: { displayName: 'Riders' },
			config: { joinPolicy: 'x', other: 1 },
			publicRead: true
		});
		mocks.repoHasDeclaration.mockResolvedValue(true);
		await saveGroupSettings(
			writer,
			{ did: GROUP, handle: null },
			{ ...SETTINGS, joinPolicy: null },
			true
		);
		expect(writes.map(([, body]) => body.collection)).toEqual(['org.atgrp.about']);
	});

	it('writes another the person picked, keeping the rest of the config', async () => {
		const { writer, writes } = group({
			about: { displayName: 'Riders' },
			config: { joinPolicy: 'x', other: 1 },
			publicRead: true
		});
		mocks.repoHasDeclaration.mockResolvedValue(true);
		await saveGroupSettings(writer, { did: GROUP, handle: null }, SETTINGS, true);
		expect(writes.find(([, body]) => body.collection === 'org.atgrp.config')?.[1].record).toEqual({
			$type: 'org.atgrp.config',
			joinPolicy: 'open',
			other: 1
		});
	});
});

describe('saving the settings', () => {
	const about = {
		displayName: 'Riders',
		avatar: {
			$type: 'blob',
			ref: { $link: 'bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku' }
		}
	};

	it('makes a group private first: the whole policy, its grants kept, then the config and about', async () => {
		const { writer, writes } = group({
			about,
			config: { joinPolicy: 'approval' },
			publicRead: true
		});
		mocks.repoHasDeclaration.mockResolvedValue(true);
		await saveGroupSettings(
			writer,
			{ did: GROUP, handle: null },
			{ ...SETTINGS, public: false },
			true
		);

		expect(writes.map(([nsid]) => nsid)).toEqual([
			'com.atproto.space.updateSpace',
			'com.atproto.space.putRecord',
			'com.atproto.space.putRecord'
		]);
		expect(writes[0][1]).toEqual({
			space: META,
			policy: { $type: 'org.atgrp.policy', grants: GRANTS, publicRead: false }
		});
		// The host took the declaration down; the index is told, and nothing is written for it.
		expect(mocks.notifyIndex).toHaveBeenCalledWith(`at://${GROUP}/org.atgrp.declaration/self`);
		expect(writes[1][1]).toEqual({
			repo: GROUP,
			space: META,
			collection: 'org.atgrp.config',
			rkey: 'self',
			record: { $type: 'org.atgrp.config', joinPolicy: 'open' }
		});
		expect(writes[2][1]).toEqual({
			repo: GROUP,
			space: META,
			collection: 'org.atgrp.about',
			rkey: 'self',
			record: {
				$type: 'org.atgrp.about',
				displayName: 'Night Riders',
				description: 'We ride at night.',
				website: 'https://riders.example/',
				avatar: about.avatar
			}
		});
		expect(mocks.storeCachedProfile).toHaveBeenCalledWith(
			{ did: GROUP, handle: null },
			{
				profile: {
					name: 'Night Riders',
					description: 'We ride at night.',
					website: 'https://riders.example/'
				},
				public: false
			}
		);
	});

	it('makes a group public first, and writes nothing for its declaration, which the host puts up', async () => {
		const { writer, writes } = group({ about, config: { joinPolicy: 'approval' } });
		mocks.repoHasDeclaration.mockResolvedValue(false);
		await saveGroupSettings(writer, { did: GROUP, handle: null }, SETTINGS, false);
		expect(writes.map(([nsid]) => nsid)).toEqual([
			'com.atproto.space.updateSpace',
			'com.atproto.space.putRecord',
			'com.atproto.space.putRecord'
		]);
		expect(writes[0][1]).toEqual({
			space: META,
			policy: { $type: 'org.atgrp.policy', grants: GRANTS, publicRead: true }
		});
	});

	it('removes a description and a website left empty', async () => {
		const { writer, writes } = group({
			about: { displayName: 'Riders', description: 'old', website: 'https://old.example/' },
			publicRead: true
		});
		mocks.repoHasDeclaration.mockResolvedValue(true);
		await saveGroupSettings(
			writer,
			{ did: GROUP, handle: null },
			{ ...SETTINGS, description: null, website: null },
			true
		);
		expect(writes.at(-1)?.[1].record).toEqual({
			$type: 'org.atgrp.about',
			displayName: 'Night Riders'
		});
		// And from the profile cached for visitors.
		expect(mocks.storeCachedProfile).toHaveBeenCalledWith(
			{ did: GROUP, handle: null },
			{ profile: { name: 'Night Riders', description: null }, public: true }
		);
	});

	it('keeps a visibility someone changed since the form was shown', async () => {
		const { writer, writes } = group({ about, publicRead: true });
		mocks.repoHasDeclaration.mockResolvedValue(true);
		// The form showed it private and leaves it so; someone made it public since.
		await saveGroupSettings(
			writer,
			{ did: GROUP, handle: null },
			{ ...SETTINGS, public: false },
			false
		);
		expect(writes.map(([nsid]) => nsid)).not.toContain('com.atproto.space.updateSpace');
		expect(mocks.notifyIndex).not.toHaveBeenCalled();
		expect(mocks.storeCachedProfile.mock.calls[0][1]).toMatchObject({ public: true });
	});
});

describe("saving the group's picture", () => {
	const about = { displayName: 'Riders', avatar: UPLOADED };
	const picture = () => new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' });

	it('uploads a new one as the group before any write, and the about record and its cached copy name it', async () => {
		const { writer, writes } = group({ about: { displayName: 'Riders' }, publicRead: false });
		mocks.repoHasDeclaration.mockResolvedValue(false);
		await saveGroupSettings(writer, { did: GROUP, handle: null }, SETTINGS, false, picture());
		expect(writes.map(([nsid]) => nsid)).toEqual([
			'com.atproto.repo.uploadBlob',
			'com.atproto.space.updateSpace',
			'com.atproto.space.putRecord',
			'com.atproto.space.putRecord'
		]);
		expect(writes[0][1]).toEqual({ type: 'image/png' });
		expect(writes.at(-1)?.[1].record).toMatchObject({ avatar: UPLOADED });
		expect(mocks.storeCachedProfile.mock.calls[0][1]).toMatchObject({
			profile: { avatar: { cid: UPLOADED.ref.$link, type: 'image/png' } },
			public: true
		});
	});

	it('writes nothing when the host refuses the upload', async () => {
		// Made public, which would otherwise be written first.
		const { writer, writes } = group(
			{ about: { displayName: 'Riders' }, publicRead: false },
			'com.atproto.repo.uploadBlob'
		);
		mocks.repoHasDeclaration.mockResolvedValue(false);
		await expect(
			saveGroupSettings(writer, { did: GROUP, handle: null }, SETTINGS, false, picture())
		).rejects.toMatchObject({ error: 'InvalidRequest' });
		expect(writes).toEqual([]);
		expect(mocks.storeCachedProfile).not.toHaveBeenCalled();
	});

	it('removes the one the group has, from the record and its cached copy', async () => {
		const { writer, writes } = group({ about, publicRead: true });
		mocks.repoHasDeclaration.mockResolvedValue(true);
		await saveGroupSettings(writer, { did: GROUP, handle: null }, SETTINGS, true, 'remove');
		expect(writes.map(([nsid]) => nsid)).not.toContain('com.atproto.repo.uploadBlob');
		expect(writes.at(-1)?.[1].record).not.toHaveProperty('avatar');
		expect(mocks.storeCachedProfile.mock.calls[0][1].profile).not.toHaveProperty('avatar');
	});

	it('reads whether the group has one, for the form to offer removing it', async () => {
		const { writer } = group({ about, publicRead: true });
		mocks.repoHasDeclaration.mockResolvedValue(true);
		expect(await readGroupSettings(writer)).toMatchObject({ picture: true });
	});
});
