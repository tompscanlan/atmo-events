import { beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:workers';
import { error } from '@sveltejs/kit';
import { TokenRefreshError } from '@atcute/oauth-node-client';
import * as v from 'valibot';
import { GroupEventRefused } from './server/group-events';
import { XrpcError } from './server/xrpc';

const mocks = vi.hoisted(() => ({
	getRequestEvent: vi.fn(),
	requireGroupWriter: vi.fn(),
	requireLinkedAbilities: vi.fn(),
	requireStoredLink: vi.fn(),
	notifyIndex: vi.fn(),
	unlinkGroup: vi.fn(),
	notePostRefused: vi.fn(),
	handle: vi.fn(),
	putMembersOnlyEvent: vi.fn(),
	refuseMembersOnlyKey: vi.fn(),
	turnOnMembersOnly: vi.fn(),
	resolveGroup: vi.fn(),
	saveSettings: vi.fn()
}));
// Each command keeps its schema, which SvelteKit checks the input against before the handler runs.
vi.mock('$app/server', () => ({
	command: (schema: unknown, handler: unknown) =>
		Object.assign(handler as object, { __: { type: 'command' }, schema }),
	getRequestEvent: mocks.getRequestEvent
}));
vi.mock('./server/context', () => ({
	GROUP_NOT_FOUND: 'Group not found',
	NO_SETTINGS: "Your role in this group doesn't let you change its settings.",
	requireGroupWriter: mocks.requireGroupWriter,
	requireLinkedAbilities: mocks.requireLinkedAbilities,
	requireStoredLink: mocks.requireStoredLink
}));
vi.mock('./server/group', () => ({
	notifyIndex: mocks.notifyIndex,
	resolveGroup: mocks.resolveGroup
}));
vi.mock('./server/settings', async (importActual) => ({
	parseGroupSettings: (await importActual<typeof import('./server/settings')>()).parseGroupSettings,
	saveGroupSettings: mocks.saveSettings
}));
vi.mock('./server/sign-in', () => ({
	unlinkGroup: mocks.unlinkGroup,
	notePostRefused: mocks.notePostRefused
}));
vi.mock('./server/group-events', async (importActual) => ({
	...(await importActual<typeof import('./server/group-events')>()),
	putMembersOnlyEvent: mocks.putMembersOnlyEvent,
	refuseMembersOnlyKey: mocks.refuseMembersOnlyKey,
	turnOnMembersOnly: mocks.turnOnMembersOnly
}));

import { memoryKV } from './server/__fixtures__/kv';
import { hasRoleDropNote, noteRoleDrop } from './server/role-note';
import {
	deleteGroupEvent,
	putGroupEvent,
	roleDropShown,
	saveGroupSettings,
	turnOnMembersOnlyEvents,
	unlinkGroupSession,
	uploadGroupBlob
} from './group.remote';

const GROUP = 'did:plc:group';
const ALICE = 'did:plc:alice';

beforeEach(() => {
	vi.resetAllMocks();
	mocks.getRequestEvent.mockReturnValue({ locals: { did: ALICE } });
	mocks.requireGroupWriter.mockResolvedValue({ did: GROUP, handle: mocks.handle });
	mocks.handle.mockImplementation(async () => Response.json({ uri: 'at://u', cid: 'c' }));
	mocks.refuseMembersOnlyKey.mockResolvedValue(undefined);
});

describe('group writes', () => {
	it("go out only on the caller's own linked session", async () => {
		mocks.requireGroupWriter.mockImplementation(() => error(404, 'Group not found'));
		await expect(putGroupEvent({ groupDid: GROUP, rkey: 'r', record: {} })).rejects.toMatchObject({
			status: 404
		});
		expect(mocks.requireGroupWriter).toHaveBeenCalledWith(GROUP, ALICE);
		expect(mocks.handle).not.toHaveBeenCalled();
	});

	it("write an event to the group's own repo and tell the index", async () => {
		expect(await putGroupEvent({ groupDid: GROUP, rkey: 'r', record: { name: 'Meet' } })).toEqual({
			uri: 'at://u',
			cid: 'c'
		});
		const [pathname, init] = mocks.handle.mock.calls[0];
		expect(pathname).toBe('/xrpc/com.atproto.repo.putRecord');
		expect(JSON.parse(init.body)).toEqual({
			repo: GROUP,
			collection: 'community.lexicon.calendar.event',
			rkey: 'r',
			record: { name: 'Meet' }
		});
		expect(mocks.notifyIndex).toHaveBeenCalledWith('at://u');
	});

	it("check the group's calendar space for the key first, as the group", async () => {
		await putGroupEvent({ groupDid: GROUP, rkey: 'r', record: { name: 'Meet' } });
		expect(mocks.refuseMembersOnlyKey).toHaveBeenCalledWith(
			{ did: GROUP, handle: mocks.handle },
			'r'
		);
	});

	it.each([['members-only', 'a members-only event stays members-only']] as const)(
		'refuse a public save the calendar space refuses (%s), writing nothing',
		async (reason, words) => {
			mocks.refuseMembersOnlyKey.mockRejectedValue(new GroupEventRefused(reason));
			await expect(
				putGroupEvent({ groupDid: GROUP, rkey: 'r', record: { name: 'Meet' } })
			).rejects.toMatchObject({ status: 409, body: { message: expect.stringContaining(words) } });
			expect(mocks.handle).not.toHaveBeenCalled();
			expect(mocks.notifyIndex).not.toHaveBeenCalled();
		}
	);

	it('delete an event from the group repo and tell the index', async () => {
		await deleteGroupEvent({ groupDid: GROUP, rkey: 'r' });
		const [pathname, init] = mocks.handle.mock.calls[0];
		expect(pathname).toBe('/xrpc/com.atproto.repo.deleteRecord');
		expect(JSON.parse(init.body)).toEqual({
			repo: GROUP,
			collection: 'community.lexicon.calendar.event',
			rkey: 'r'
		});
		expect(mocks.notifyIndex).toHaveBeenCalledWith(
			`at://${GROUP}/community.lexicon.calendar.event/r`
		);
	});

	it('upload a blob as the group, of the type it was given, and return it', async () => {
		const blob = { $type: 'blob', ref: { $link: 'bafy' }, mimeType: 'image/png', size: 3 };
		mocks.handle.mockImplementation(async () => Response.json({ blob }));
		expect(
			await uploadGroupBlob({ groupDid: GROUP, bytes: [1, 2, 3], mimeType: 'image/png' })
		).toEqual(blob);
		expect(mocks.requireGroupWriter).toHaveBeenCalledWith(GROUP, ALICE);
		const [pathname, init] = mocks.handle.mock.calls[0];
		expect(pathname).toBe('/xrpc/com.atproto.repo.uploadBlob');
		expect(init.headers).toEqual({ 'content-type': 'image/png' });
		expect([...new Uint8Array(await init.body.arrayBuffer())]).toEqual([1, 2, 3]);
	});

	it.each([
		['may still post members-only events', { post: true, membersOnly: true }, true],
		['may still turn members-only events on', { post: true, turnOnMembersOnly: true }, true],
		['may do nothing else', { post: true, membersOnly: false, turnOnMembersOnly: false }, false]
	])(
		'report a refusal as a 403 with a reason, without the PDS wording, for a link that %s',
		async (_, can, kept) => {
			mocks.requireLinkedAbilities.mockResolvedValue({
				writer: { did: GROUP, handle: mocks.handle },
				can
			});
			mocks.handle.mockImplementation(async () =>
				Response.json({ error: 'Forbidden', message: 'x' }, { status: 403 })
			);
			for (const write of [
				() => putGroupEvent({ groupDid: GROUP, rkey: 'r', record: {} }),
				() => deleteGroupEvent({ groupDid: GROUP, rkey: 'r' }),
				() => uploadGroupBlob({ groupDid: GROUP, bytes: [1], mimeType: 'image/png' })
			]) {
				await expect(write()).rejects.toMatchObject({
					status: 403,
					body: { message: 'Your role in this group no longer allows that.' }
				});
			}
			expect(mocks.notifyIndex).not.toHaveBeenCalled();
			if (kept) {
				// It stops offering public posting, and keeps what it may still do.
				expect(mocks.notePostRefused).toHaveBeenCalledTimes(3);
				expect(mocks.notePostRefused).toHaveBeenCalledWith(GROUP, ALICE);
				expect(mocks.unlinkGroup).not.toHaveBeenCalled();
			} else {
				// A link that can do nothing is dropped: the person approves afresh once their role can.
				expect(mocks.unlinkGroup).toHaveBeenCalledTimes(3);
				expect(mocks.unlinkGroup).toHaveBeenCalledWith(GROUP, ALICE);
				expect(mocks.notePostRefused).not.toHaveBeenCalled();
			}
		}
	);

	it('report a members-only save refused for the role as a 403, and keep the link as it is', async () => {
		mocks.putMembersOnlyEvent.mockRejectedValue(
			new XrpcError('com.atproto.space.putRecord', 403, 'NotAuthorized')
		);
		await expect(
			putGroupEvent({ groupDid: GROUP, rkey: 'r', record: {}, placement: 'members' })
		).rejects.toMatchObject({
			status: 403,
			body: { message: 'Your role in this group no longer allows that.' }
		});
		// Public posting, which the host may still allow, is untouched: only the scope and the
		// calendar's policy say what members-only posting the page offers.
		expect(mocks.notePostRefused).not.toHaveBeenCalled();
		expect(mocks.unlinkGroup).not.toHaveBeenCalled();
	});

	it('report a link the host no longer takes as a 403 that says to approve again', async () => {
		mocks.handle.mockResolvedValue(Response.json({ error: 'invalid_token' }, { status: 401 }));
		await expect(putGroupEvent({ groupDid: GROUP, rkey: 'r', record: {} })).rejects.toMatchObject({
			status: 403,
			body: { message: expect.stringContaining('Approve it again') }
		});
		mocks.handle.mockRejectedValue(new TokenRefreshError(GROUP, 'invalid_grant'));
		await expect(deleteGroupEvent({ groupDid: GROUP, rkey: 'r' })).rejects.toMatchObject({
			status: 403,
			body: { message: expect.stringContaining('Approve it again') }
		});
		expect(mocks.unlinkGroup).not.toHaveBeenCalled();
	});

	it('report an outage as a 502, without the PDS wording', async () => {
		mocks.handle.mockImplementation(async () =>
			Response.json({ error: 'InternalServerError', message: 'x' }, { status: 500 })
		);
		await expect(putGroupEvent({ groupDid: GROUP, rkey: 'r', record: {} })).rejects.toMatchObject({
			status: 502,
			body: { message: 'Saving the event failed' }
		});
		await expect(
			uploadGroupBlob({ groupDid: GROUP, bytes: [1], mimeType: 'image/png' })
		).rejects.toMatchObject({ status: 502, body: { message: 'Upload failed' } });
		expect(mocks.notifyIndex).not.toHaveBeenCalled();
	});
});

describe('what the commands take', () => {
	const DIDS = [
		'did:plc:ewvi7nxzyoun6zhxrhs64oiz',
		'did:web:groups.example',
		'did:web:host%3A2583'
	];
	const NOT_DIDS = [
		'',
		'plc:ewvi7nxzyoun6zhxrhs64oiz',
		'did:plc:',
		'did:PLC:ewvi7nxzyoun6zhxrhs64oiz',
		'did:plc:a/b',
		'did:plc:a b',
		'did:plc:a?b',
		'did:plc:a\n',
		`did:plc:${'a'.repeat(2049)}`
	];
	const RKEYS = ['3jzfcijpj2z2a', 'self', 'a.b_c:d~e-f'];
	const NOT_RKEYS = ['', 'a/b', '../a', 'a b', 'a?b', 'a#b', 'x'.repeat(513)];

	const accepts = (command: unknown, input: unknown) =>
		v.safeParse((command as { schema: v.GenericSchema }).schema, input).success;
	const commands = [
		['unlinkGroupSession', unlinkGroupSession, (groupDid: string) => ({ groupDid })],
		['roleDropShown', roleDropShown, (groupDid: string) => ({ groupDid })],
		[
			'putGroupEvent',
			putGroupEvent,
			(groupDid: string, rkey = 'r') => ({ groupDid, rkey, record: {} })
		],
		['deleteGroupEvent', deleteGroupEvent, (groupDid: string, rkey = 'r') => ({ groupDid, rkey })],
		[
			'uploadGroupBlob',
			uploadGroupBlob,
			(groupDid: string) => ({ groupDid, bytes: [1], mimeType: 'image/png' })
		]
	] as const;

	it.each(commands)('%s takes a group only by its DID', (_name, command, input) => {
		for (const did of DIDS) expect(accepts(command, input(did)), did).toBe(true);
		for (const did of NOT_DIDS) expect(accepts(command, input(did)), did).toBe(false);
	});

	it.each([commands[2], commands[3]])('%s takes only a record key', (_name, command, input) => {
		for (const rkey of RKEYS) expect(accepts(command, input(GROUP, rkey)), rkey).toBe(true);
		for (const rkey of NOT_RKEYS) expect(accepts(command, input(GROUP, rkey)), rkey).toBe(false);
	});
});

describe('unlink', () => {
	it("forgets only the caller's own link, without needing it to work", async () => {
		mocks.requireStoredLink.mockResolvedValue(ALICE);
		await unlinkGroupSession({ groupDid: GROUP });
		expect(mocks.requireStoredLink).toHaveBeenCalledWith(GROUP, ALICE);
		expect(mocks.requireGroupWriter).not.toHaveBeenCalled();
		expect(mocks.unlinkGroup).toHaveBeenCalledWith(GROUP, ALICE);
	});
});

describe('the note of a link dropped for the role, once shown', () => {
	const OTHER = 'did:plc:other';
	const BOB = 'did:plc:bob';
	beforeEach(async () => {
		Object.assign(env, { GROUP_HOST_URL: 'https://host.example', OAUTH_SESSIONS: memoryKV() });
		for (const [group, person] of [
			[GROUP, ALICE],
			[OTHER, ALICE],
			[GROUP, BOB]
		]) {
			await noteRoleDrop(group, person);
		}
	});

	it('is cleared for the caller and that group only', async () => {
		expect(await roleDropShown({ groupDid: GROUP })).toEqual({ ok: true });
		expect(await hasRoleDropNote(GROUP, ALICE)).toBe(false);
		expect(await hasRoleDropNote(OTHER, ALICE)).toBe(true);
		expect(await hasRoleDropNote(GROUP, BOB)).toBe(true);
	});

	it('is the same 404 to someone signed out, and clears nothing', async () => {
		mocks.getRequestEvent.mockReturnValue({ locals: { did: null } });
		await expect(roleDropShown({ groupDid: GROUP })).rejects.toMatchObject({ status: 404 });
		expect(await hasRoleDropNote(GROUP, ALICE)).toBe(true);
		expect(await hasRoleDropNote(GROUP, BOB)).toBe(true);
	});
});

describe('turning members-only events on', () => {
	beforeEach(() => {
		mocks.requireLinkedAbilities.mockResolvedValue({
			writer: { did: GROUP, handle: mocks.handle },
			can: { turnOnMembersOnly: true, membersOnly: false }
		});
	});

	it("does it as the group, on the caller's own link", async () => {
		mocks.turnOnMembersOnly.mockResolvedValue({ state: 'ready', posters: [], space: 's' });
		expect(await turnOnMembersOnlyEvents({ groupDid: GROUP })).toEqual({ ok: true });
		expect(mocks.requireLinkedAbilities).toHaveBeenCalledWith(GROUP, ALICE);
		expect(mocks.turnOnMembersOnly).toHaveBeenCalledWith({ did: GROUP, handle: mocks.handle }, []);
	});

	it.each([
		['may post there, but not make the calendar', { turnOnMembersOnly: false, membersOnly: true }]
	])('is refused, with nothing read or chosen, for a link that %s', async (_, can) => {
		mocks.requireLinkedAbilities.mockResolvedValue({
			writer: { did: GROUP, handle: mocks.handle },
			can
		});
		await expect(turnOnMembersOnlyEvents({ groupDid: GROUP })).rejects.toMatchObject({
			status: 403,
			body: { message: "Your role in this group doesn't let you turn on members-only events." }
		});
		expect(mocks.turnOnMembersOnly).not.toHaveBeenCalled();
		expect(mocks.handle).not.toHaveBeenCalled();
	});

	it('says plainly why when the group has a calendar atmo may not post to, and makes none', async () => {
		mocks.turnOnMembersOnly.mockRejectedValue(new GroupEventRefused('calendar-space-not-granted'));
		await expect(turnOnMembersOnlyEvents({ groupDid: GROUP })).rejects.toMatchObject({
			status: 409,
			body: {
				message:
					'This group already has a calendar for its members, but its settings let no role post events to it from atmo, so atmo made no second one. An admin can allow it at the group host.'
			}
		});
	});
});

describe('settings', () => {
	const form = {
		name: 'Night Riders',
		description: '',
		website: 'https://riders.example',
		joinPolicy: 'open',
		public: true
	};
	const writer = { did: GROUP, handle: mocks.handle };

	beforeEach(() => {
		mocks.requireLinkedAbilities.mockResolvedValue({ writer, can: { settings: true } });
		mocks.resolveGroup.mockResolvedValue({
			did: GROUP,
			handle: 'riders.example',
			pds: 'https://h'
		});
	});

	it("saves them as the group, on the caller's own link, keeping the picture unless one is sent", async () => {
		expect(
			await saveGroupSettings({ groupDid: GROUP, shownPublic: false, settings: form })
		).toEqual({ ok: true });
		expect(mocks.requireLinkedAbilities).toHaveBeenCalledWith(GROUP, ALICE);
		expect(mocks.saveSettings).toHaveBeenCalledWith(
			writer,
			{ did: GROUP, handle: 'riders.example', pds: 'https://h' },
			{
				name: 'Night Riders',
				description: null,
				website: 'https://riders.example/',
				joinPolicy: 'open',
				public: true
			},
			false,
			'keep'
		);
	});

	it('passes a new picture on as an image of its type, and null as removing it', async () => {
		const picture = { bytes: [137, 80, 78, 71], mimeType: 'image/png' };
		await saveGroupSettings({ groupDid: GROUP, shownPublic: true, settings: form, picture });
		const sent = mocks.saveSettings.mock.calls[0][4] as Blob;
		expect(sent.type).toBe('image/png');
		expect([...new Uint8Array(await sent.arrayBuffer())]).toEqual(picture.bytes);
		await saveGroupSettings({ groupDid: GROUP, shownPublic: true, settings: form, picture: null });
		expect(mocks.saveSettings.mock.calls[1][4]).toBe('remove');
	});

	it("refuses a link whose granted scope can't change them, and writes nothing", async () => {
		mocks.requireLinkedAbilities.mockResolvedValue({ writer, can: { settings: false } });
		await expect(
			saveGroupSettings({ groupDid: GROUP, shownPublic: true, settings: form })
		).rejects.toMatchObject({
			status: 403,
			body: { message: expect.stringContaining('settings') }
		});
		expect(mocks.saveSettings).not.toHaveBeenCalled();
	});

	it('says what is wrong with a form it cannot take, and writes nothing', async () => {
		await expect(
			saveGroupSettings({ groupDid: GROUP, shownPublic: true, settings: { ...form, name: ' ' } })
		).rejects.toMatchObject({ status: 400, body: { message: expect.stringContaining('name') } });
		expect(mocks.saveSettings).not.toHaveBeenCalled();
	});

	it.each([
		[new XrpcError('com.atproto.space.updateSpace', 403, 'NotAuthorized'), 403, 'settings'],
		[new XrpcError('com.atproto.space.getDelegationToken', 401, 'invalid_token'), 403, 'stopped'],
		[new XrpcError('com.atproto.space.putRecord', 400, 'InvalidRequest'), 400, 'did not take'],
		[new Error('fetch failed'), 502, 'could not be reached']
	])('answers %s with a %i that says why', async (refusal, status, words) => {
		mocks.saveSettings.mockRejectedValue(refusal);
		await expect(
			saveGroupSettings({ groupDid: GROUP, shownPublic: true, settings: form })
		).rejects.toMatchObject({ status, body: { message: expect.stringContaining(words) } });
	});

	it('takes only a picture of a type and size the group host takes', () => {
		const accepts = (picture: unknown) =>
			v.safeParse((saveGroupSettings as unknown as { schema: v.GenericSchema }).schema, {
				groupDid: GROUP,
				shownPublic: true,
				settings: form,
				picture
			}).success;
		expect(accepts({ bytes: [1], mimeType: 'image/webp' })).toBe(true);
		expect(accepts({ bytes: [1], mimeType: 'image/gif' })).toBe(false);
		expect(accepts({ bytes: [1], mimeType: 'image/svg+xml' })).toBe(false);
		expect(accepts({ bytes: [], mimeType: 'image/png' })).toBe(false);
		expect(accepts({ bytes: new Array(2_000_001).fill(0), mimeType: 'image/png' })).toBe(false);
	});
});
