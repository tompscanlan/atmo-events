import { beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:workers';
import {
	calendarHosts,
	fakeCalendar,
	grantedAsGroup,
	GROUP,
	MEMBERS,
	READY_POLICY
} from './__fixtures__/group-calendar';
import { memoryKV } from './__fixtures__/kv';
import { GROUP_CALENDAR_POLICY_SCOPE, GROUP_META_READ_SCOPE, MEMBERS_ONLY_SCOPES } from '../scopes';

const mocks = vi.hoisted(() => ({ networkFetch: vi.fn<typeof fetch>() }));
vi.mock('#lib/atproto/network.js', () => ({
	atprotoNetwork: () => ({
		fetch: (input: RequestInfo | URL, init?: RequestInit) => mocks.networkFetch(input, init),
		isolated: false,
		assertUrl: () => {}
	})
}));

import { readyEventPoster } from './event-poster';
import { calendarSpaceState, readCalendarSpace } from './group-events';
import { RosterRefused } from './roster';

let calendar: ReturnType<typeof fakeCalendar>;
const writer = () => ({ did: GROUP, handle: calendar.groupHandle, spaces: calendarHosts });
const sent = (nsid: string) => calendar.state.sent.filter(([, called]) => called === nsid);
const POSTS_EVENTS =
	'space:community.lexicon.calendar.collection?collection=community.lexicon.calendar.event';

beforeEach(() => {
	vi.resetAllMocks();
	vi.spyOn(console, 'error').mockImplementation(() => {});
	calendar = fakeCalendar();
	mocks.networkFetch.mockImplementation(calendar.fetch);
	Object.assign(env, { OAUTH_SESSIONS: memoryKV() });
	// An admin's link, which may change the calendar's policy.
	calendar.state.groupScope = grantedAsGroup(
		[GROUP_META_READ_SCOPE, ...MEMBERS_ONLY_SCOPES, GROUP_CALENDAR_POLICY_SCOPE].join(' ')
	);
	calendar.state.roles.set('admin', { displayName: 'admin' });
	calendar.state.roles.set('member', { default: true });
});

describe('getting "Event poster" ready to give', () => {
	it('makes the role, posting public events, and lets it post to the members-only calendar, keeping its other grants', async () => {
		calendar.state.policy = READY_POLICY;
		await readyEventPoster(writer());
		expect(sent('com.atproto.space.createRecord')).toEqual([
			[
				'group',
				'com.atproto.space.createRecord',
				{
					repo: GROUP,
					space: MEMBERS,
					collection: 'org.atgrp.role',
					rkey: 'event-poster',
					record: {
						$type: 'org.atgrp.role',
						displayName: 'Event poster',
						permissions: ['repo:community.lexicon.calendar.event']
					}
				}
			]
		]);
		expect(calendar.state.policy).toEqual({
			...READY_POLICY,
			grants: [...READY_POLICY.grants, { role: 'event-poster', permissions: [POSTS_EVENTS] }]
		});
		// Read back as atmo reads a calendar: still one to post to, and the role posts there.
		expect(await calendarSpaceState(writer())).toBe('ready');
		expect((await readCalendarSpace(writer())).posters).toContain('event-poster');
	});

	it('uses one made at the group host as it is, and changes no calendar while members-only events are off', async () => {
		calendar.state.roles.set('event-poster', { displayName: 'Posters', permissions: [] });
		await readyEventPoster(writer());
		expect(sent('com.atproto.space.createRecord')).toEqual([]);
		expect(sent('com.atproto.space.updateSpace')).toEqual([]);
		expect(calendar.state.roles.get('event-poster')).toEqual({
			displayName: 'Posters',
			permissions: []
		});
	});

	it('writes nothing when the role is there and posts to the calendar already', async () => {
		calendar.state.roles.set('event-poster', { displayName: 'Event poster' });
		calendar.state.policy = {
			...READY_POLICY,
			grants: [...READY_POLICY.grants, { role: 'event-poster', permissions: [POSTS_EVENTS] }]
		};
		await readyEventPoster(writer());
		expect(sent('com.atproto.space.createRecord')).toEqual([]);
		expect(sent('com.atproto.space.updateSpace')).toEqual([]);
	});

	it('takes the role another admin made since the read', async () => {
		calendar.state.refuse.set(
			'com.atproto.space.createRecord',
			Response.json({ error: 'InvalidRequest' }, { status: 400 })
		);
		// The host made it meanwhile: the second read finds it.
		const listed = calendar.fetch;
		let reads = 0;
		mocks.networkFetch.mockImplementation(async (input, init) => {
			if (String(input).includes('listRecords') && String(input).includes('org.atgrp.role')) {
				if (++reads === 2)
					calendar.state.roles.set('event-poster', { displayName: 'Event poster' });
			}
			return listed(input, init);
		});
		await expect(readyEventPoster(writer())).resolves.toBeUndefined();
	});

	it('changes nothing more, and says so, when the calendar could not be checked', async () => {
		calendar.state.policy = READY_POLICY;
		calendar.state.refuse.set('com.atproto.space.getSpace', new Response('', { status: 502 }));
		await expect(readyEventPoster(writer())).rejects.toEqual(
			new RosterRefused('calendar-unchecked')
		);
		expect(sent('com.atproto.space.updateSpace')).toEqual([]);
		expect(calendar.state.policy).toEqual(READY_POLICY);
	});
});
