import { beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:workers';
import { membersOnlyEventUri } from '../calendar';
import {
	CALENDAR,
	calendarHosts,
	event,
	fakeCalendar,
	GROUP,
	READY_POLICY
} from './__fixtures__/group-calendar';
import { memoryKV } from './__fixtures__/kv';

let calendar: ReturnType<typeof fakeCalendar>;
/** A group whose host never answers. */
const SLOW = 'did:plc:slowgroup';

vi.mock('#lib/atproto/network.js', () => ({
	atprotoNetwork: () => ({
		fetch: (input: RequestInfo | URL, init?: RequestInit) =>
			String(input).includes(encodeURIComponent(SLOW)) || String(init?.body ?? '').includes(SLOW)
				? new Promise<Response>(() => {})
				: calendar.fetch(input, init),
		isolated: false,
		assertUrl: () => {}
	})
}));
/** The group's public name as atmo has it, or null where it has none. */
let publicName: string | null;
vi.mock('./known-group', () => ({ groupHostName: async () => publicName }));
vi.mock('#lib/private-events/server/people.js', () => ({
	verifiedHandle: async (did: string) => (did === GROUP ? 'knitters.example.com' : null)
}));

const { myGroupEvents } = await import('./your-group-events');

const MEMBER = 'did:plc:member';
const RSVP = 'community.lexicon.calendar.rsvp';
const member = () => ({
	did: MEMBER,
	scope: 'atproto',
	handle: calendar.personHandle(MEMBER)
});
const answer = (rkey: string, status: string) =>
	calendar.state.rsvps.set(`${MEMBER}/${rkey}`, {
		$type: RSVP,
		status: `${RSVP}#${status}`,
		subject: { uri: membersOnlyEventUri(GROUP, rkey, CALENDAR), cid: 'c' }
	});
const read = (spaces = [CALENDAR], deadline = Infinity, keepGoing?: () => void) =>
	myGroupEvents(member(), spaces, deadline, keepGoing, calendarHosts);

beforeEach(() => {
	publicName = 'Knitters';
	Object.assign(env, { OAUTH_SESSIONS: memoryKV(), GROUP_HOST_URL: 'https://host.example' });
	calendar = fakeCalendar();
	calendar.state.policy = READY_POLICY;
	calendar.state.readers.add(MEMBER);
	calendar.state.events.set('3lsupper', event('Members supper'));
	calendar.state.events.set('3lpicnic', event('Members picnic'));
	calendar.state.events.set('3lquiz', event('Members quiz'));
	answer('3lsupper', 'going');
	answer('3lpicnic', 'interested');
	answer('3lquiz', 'notgoing');
	vi.spyOn(console, 'info').mockImplementation(() => {});
});

describe("a member's own members-only events, for Your events", () => {
	it('lists those they are going to or interested in, read from the calendar, under the group', async () => {
		const found = await read();
		expect(found.map(({ event }) => event.name).sort()).toEqual([
			'Members picnic',
			'Members supper'
		]);
		expect(found.find(({ event }) => event.rkey === '3lsupper')).toMatchObject({
			href: `/groups/${encodeURIComponent(GROUP)}/events/3lsupper`,
			group: { name: 'Knitters' }
		});
	});

	it('names the group by its handle where atmo has no name for it', async () => {
		publicName = null;
		expect((await read()).map(({ group }) => group.name)).toEqual([
			'knitters.example.com',
			'knitters.example.com'
		]);
	});

	it('stops listing them once the member has left the group or lost access', async () => {
		calendar.state.readers.delete(MEMBER);
		expect(await read()).toEqual([]);
	});

	it('leaves out an event the group has since taken down', async () => {
		calendar.state.events.delete('3lsupper');
		expect((await read()).map(({ event }) => event.name)).toEqual(['Members picnic']);
	});

	it('leaves out a group that is too slow, and shows the rest by the deadline', async () => {
		const slow = `at:space/${SLOW}/community.lexicon.calendar.collection/self`;
		const keepGoing = vi.fn();
		const found = await read([slow, CALENDAR], Date.now() + 50, keepGoing);
		expect(found.map(({ event }) => event.name).sort()).toEqual([
			'Members picnic',
			'Members supper'
		]);
		expect(keepGoing).toHaveBeenCalledOnce();
	});
});
