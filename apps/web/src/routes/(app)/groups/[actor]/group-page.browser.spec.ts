import { afterEach, describe, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';
import '../../../../app.css';

const mocks = vi.hoisted(() => ({
	unlinkGroupSession: vi.fn()
}));
// The page's writes and its event list's paging go through SvelteKit remote functions, which a
// browser test has no server for.
vi.mock('#lib/groups/group.remote.js', () => mocks);
vi.mock('#lib/contrail/events.remote.js', () => ({ loadMoreEvents: vi.fn() }));

import GroupPage from './+page.svelte';

const GROUP = 'did:plc:group';

const EVENT = {
	uri: `at://${GROUP}/community.lexicon.calendar.event/e1`,
	did: GROUP,
	rkey: 'e1',
	name: 'Night ride',
	startsAt: '2099-01-01T18:00:00Z',
	createdAt: '2029-01-01T00:00:00Z'
};

/** The events part of the page's data, as its load returns it. */
const events = (upcomingEvents: (typeof EVENT)[] = []) => ({
	ongoingEvents: [],
	ongoingTotal: 0,
	ongoingTotalIsFloor: false,
	upcomingEvents,
	hasMoreUpcoming: false,
	pastEvents: [],
	hasMorePast: false,
	eventsCreated: null
});

/** The page for someone who linked the group, as its load returns it; `can` is what the session's
 *  granted scope allows. */
function linkedPage(
	linked: {
		public: boolean;
		listed: boolean;
		reapprove?: boolean;
	},
	can = { post: true },
	upcoming: (typeof EVENT)[] = []
) {
	return {
		pageTitle: 'Knitters',
		pageDescription: 'Events from Knitters.',
		group: {
			did: GROUP,
			handle: 'knit.example',
			name: 'Knitters',
			description: null,
			website: null,
			home: 'https://knit.example/',
			hostSite: { url: 'https://host.example/', name: 'host.example' },
			atHost: true,
			linked: {
				meta: { profile: { name: 'Knitters', description: null }, public: linked.public },
				listed: linked.listed,
				can,
				reapprove: linked.reapprove ?? false
			},
			relink: false,
			hasLink: true
		},
		...events(upcoming),
		signedIn: true,
		notice: null
	};
}

/** The pop-up that holds running the group, for someone who linked it. */
const manage = () => page.getByRole('dialog', { name: 'Posting tools for Knitters' });
const manageButton = () => page.getByRole('button', { name: 'Posting tools', exact: true });
async function openManage() {
	await manageButton().click();
	await expect.element(manage()).toBeVisible();
}
const shown = () => (document.body.textContent ?? '').replace(/\s+/g, ' ');

afterEach(() => vi.resetAllMocks());

describe("what a link's granted scope offers", () => {
	it('offers posting and editing to a session that may', async () => {
		render(GroupPage, {
			data: linkedPage({ public: true, listed: false }, undefined, [EVENT]) as never
		});
		await expect.element(page.getByRole('link', { name: 'Post an event' })).toBeVisible();
		// One Edit, on the event's own card: no second list of the events.
		await expect
			.element(page.getByTestId('event').getByRole('link', { name: 'Edit' }))
			.toHaveAttribute('href', `/groups/${encodeURIComponent(GROUP)}/events/e1/edit`);
		expect(page.getByRole('link', { name: 'Edit' }).elements()).toHaveLength(1);
		await expect.element(manageButton()).toBeVisible();
		// The group's own address only repeats its handle for someone who linked it.
		expect(page.getByRole('link', { name: /^Group home/ }).elements()).toHaveLength(0);
	});

	it("offers none of it to a member's session, and says why", async () => {
		render(GroupPage, {
			data: linkedPage({ public: true, listed: false }, { post: false }, [EVENT]) as never
		});
		await openManage();
		await expect
			.poll(shown)
			.toContain(
				"Your link is your approval at host.example for atmo to post as this group, but your role in it doesn't include posting events. An admin can change your role at the group host."
			);
		expect(page.getByRole('link', { name: 'Post an event' }).elements()).toHaveLength(0);
		expect(page.getByRole('link', { name: 'Edit' }).elements()).toHaveLength(0);
		expect(manage().getByRole('button', { name: 'Unlink' }).elements()).toHaveLength(1);
	});

	it('offers to approve again a link approved before atmo asked for all it does now', async () => {
		render(GroupPage, {
			data: linkedPage({ public: true, listed: true, reapprove: true }, { post: true }) as never
		});
		await openManage();
		await expect.element(page.getByRole('button', { name: 'Approve again' })).toBeVisible();
		const form = page.getByRole('button', { name: 'Approve again' }).element().closest('form');
		expect(form?.getAttribute('action')).toBe('/oauth/group/link');
		expect(new FormData(form as HTMLFormElement).get('group')).toBe(GROUP);
	});
});

describe('a link whose group host could not be reached', () => {
	it('shows the page as a visitor sees it, says why, and still unlinks', async () => {
		const data = linkedPage({ public: true, listed: true });
		render(GroupPage, {
			data: { ...data, group: { ...data.group, linked: null, unreachable: true } } as never
		});
		await expect.poll(shown).toContain("The group host couldn't be reached through your link");
		expect(page.getByRole('button', { name: 'Link it' }).elements()).toHaveLength(0);
		expect(manageButton().elements()).toHaveLength(0);
		expect(page.getByRole('button', { name: 'Unlink' }).elements()).toHaveLength(1);
		expect(page.getByRole('link', { name: 'Post an event' }).elements()).toHaveLength(0);
	});
});

describe('unlinking', () => {
	const asking = () => page.getByRole('dialog', { name: 'Unlink Knitters?' });
	const SAYS =
		"This ends only your own link, so atmo stops posting as this group for you. The group, its events, its members and other people's links stay as they are. You can approve posting again from this page.";

	it('asks first from Posting tools, saying what it ends and what it leaves, and keeps the link on Keep the link', async () => {
		render(GroupPage, { data: linkedPage({ public: true, listed: true }) as never });
		await openManage();
		await manage().getByRole('button', { name: 'Unlink' }).click();
		await expect.element(asking()).toBeVisible();
		expect(asking().element().textContent?.replace(/\s+/g, ' ')).toContain(SAYS);
		expect(mocks.unlinkGroupSession).not.toHaveBeenCalled();

		await asking().getByRole('button', { name: 'Keep the link' }).click();
		await expect.element(manage()).toBeVisible();
		expect(mocks.unlinkGroupSession).not.toHaveBeenCalled();
	});

	it('unlinks once confirmed', async () => {
		render(GroupPage, { data: linkedPage({ public: true, listed: true }) as never });
		await openManage();
		await manage().getByRole('button', { name: 'Unlink' }).click();
		await asking().getByRole('button', { name: 'Unlink' }).click();
		await expect.poll(() => mocks.unlinkGroupSession.mock.calls).toEqual([[{ groupDid: GROUP }]]);
	});

	it('asks first for a link that can only be unlinked, too', async () => {
		const data = linkedPage({ public: true, listed: true });
		render(GroupPage, {
			data: { ...data, group: { ...data.group, linked: null, unreachable: true } } as never
		});
		await page.getByRole('button', { name: 'Unlink' }).click();
		await expect.element(asking()).toBeVisible();
		expect(mocks.unlinkGroupSession).not.toHaveBeenCalled();
	});
});

/** The page for a signed-in person who has not linked the group, as its load returns it. */
function personPage() {
	return {
		pageTitle: 'Knitters',
		pageDescription: 'Events from Knitters.',
		group: {
			did: GROUP,
			handle: 'knit.example',
			name: 'Knitters',
			description: null,
			website: null,
			home: 'https://knit.example/',
			hostSite: { url: 'https://host.example/', name: 'host.example' },
			atHost: true,
			linked: null,
			relink: false,
			hasLink: false
		},
		...events(),
		signedIn: true,
		notice: null
	};
}

describe('posting for the group, offered to someone signed in', () => {
	const offer = () => page.getByRole('button', { name: 'Post an event' });
	const WHY =
		'host.example asks each person once to approve atmo posting for the group. It only works if your role in the group allows posting. Seeing its events never needs it.';

	it('offers one quiet line, worded as posting, that goes to the group host and on to the form', async () => {
		render(GroupPage, { data: personPage() as never });
		await expect.element(offer()).toBeVisible();
		expect(shown()).toContain('Do you post events for this group?');
		const form = offer().element().closest('form');
		expect(form?.getAttribute('action')).toBe('/oauth/group/link');
		expect(form?.getAttribute('method')).toBe('POST');
		const sent = new FormData(form as HTMLFormElement);
		expect(sent.get('group')).toBe(GROUP);
		expect(sent.get('then')).toBe('post');
		// At the foot of the page, not in the header.
		const header = page.getByRole('region', { name: 'Group', exact: true }).element();
		expect(header.contains(offer().element())).toBe(false);
		// Why, folded in place until asked for.
		const why = page.getByText('Why you approve this at host.example');
		await expect.element(why).toBeVisible();
		await expect.element(page.getByText(WHY)).not.toBeVisible();
		await why.click();
		await expect.element(page.getByText(WHY)).toBeVisible();
	});

	it('leaves someone whose approval could not post without a link, told what to do next', async () => {
		const NO_POSTING =
			"Your role in this group doesn't include posting events. An admin can change that at the group host; then try again here.";
		render(GroupPage, { data: { ...personPage(), notice: NO_POSTING } as never });
		await expect.element(page.getByRole('status').filter({ hasText: NO_POSTING })).toBeVisible();
		expect(manageButton().elements()).toHaveLength(0);
		expect(page.getByRole('link', { name: 'Post an event' }).elements()).toHaveLength(0);
		await expect.element(offer()).toBeVisible();
	});

	it('offers nothing about posting to a visitor who is not signed in', async () => {
		render(GroupPage, { data: { ...personPage(), signedIn: false } as never });
		await expect.element(page.getByRole('heading', { level: 1 })).toBeVisible();
		expect(offer().elements()).toHaveLength(0);
		expect(shown()).not.toContain('post events for this group');
		expect(page.getByRole('button', { name: /link/i }).elements()).toHaveLength(0);
	});

	it('asks to approve again, worded as posting, when an approval stopped working', async () => {
		const data = personPage();
		render(GroupPage, {
			data: { ...data, group: { ...data.group, relink: true, hasLink: true } } as never
		});
		await expect.poll(shown).toContain('Posting for this group stopped working at host.example.');
		const again = page.getByRole('button', { name: 'Approve again' });
		const form = again.element().closest('form');
		expect(form?.getAttribute('action')).toBe('/oauth/group/link');
		expect(new FormData(form as HTMLFormElement).get('then')).toBe('post');
		expect(offer().elements()).toHaveLength(0);
		expect(page.getByRole('button', { name: 'Unlink' }).elements()).toHaveLength(1);
	});
});

describe("the group's header", () => {
	const withLinks = (website: string | null, home: string | null) => {
		const data = personPage();
		return { ...data, group: { ...data.group, website, home } };
	};

	it('shows it as a group, by its name and address', async () => {
		render(GroupPage, { data: personPage() as never });
		await expect.element(page.getByRole('heading', { level: 1, name: 'Knitters' })).toBeVisible();
		await expect.element(page.getByText('Group', { exact: true })).toBeVisible();
		await expect.element(page.getByText('@knit.example')).toBeVisible();
	});

	it("links its website and its own address, each in a new tab that can't reach back", async () => {
		render(GroupPage, {
			data: withLinks('https://yarn.example/club', 'https://knit.example/') as never
		});
		for (const [name, href] of [
			[/^Website/, 'https://yarn.example/club'],
			[/^Group home/, 'https://knit.example/']
		] as const) {
			const link = page.getByRole('link', { name });
			await expect.element(link).toHaveAttribute('href', href);
			await expect.element(link).toHaveAttribute('target', '_blank');
			await expect.element(link).toHaveAttribute('rel', 'noopener noreferrer');
		}
		// Named by its address, so it can be told from the page's own links.
		await expect.element(page.getByRole('link', { name: 'Website: yarn.example' })).toBeVisible();
		await expect
			.element(page.getByRole('link', { name: 'Group home: knit.example' }))
			.toBeVisible();
	});

	it.each(['javascript:alert(1)', 'yarn.example', ''])(
		'links no website that is not an http(s) URL (%s)',
		async (website) => {
			render(GroupPage, { data: withLinks(website, null) as never });
			await expect.element(page.getByRole('heading', { level: 1 })).toBeVisible();
			expect(page.getByRole('link', { name: /^Website/ }).elements()).toHaveLength(0);
			expect(document.querySelector('a[href^="javascript:"], a[href^="data:"]')).toBeNull();
		}
	);

	it('counts its public events, and shows no count of none', async () => {
		const data = withLinks(null, null);
		const stats = () => page.getByRole('definition').elements();
		const { rerender } = await render(GroupPage, { data: { ...data, eventsCreated: 0 } as never });
		await expect.element(page.getByRole('heading', { level: 1 })).toBeVisible();
		expect(stats()).toHaveLength(0);
		await rerender({ data: { ...data, eventsCreated: 1 } as never });
		await expect.poll(shown).toContain('1 public event');
	});

	it('links no home for a group without one', async () => {
		render(GroupPage, { data: withLinks(null, null) as never });
		await expect.element(page.getByRole('heading', { level: 1 })).toBeVisible();
		expect(page.getByRole('link', { name: /^Group home/ }).elements()).toHaveLength(0);
	});
});

describe('Posting tools', () => {
	it('is shown to no one who has not linked the group', async () => {
		render(GroupPage, { data: personPage() as never });
		await expect.element(page.getByRole('heading', { level: 1 })).toBeVisible();
		expect(manageButton().elements()).toHaveLength(0);
		expect(page.getByRole('link', { name: 'Post an event' }).elements()).toHaveLength(0);
	});

	it('puts posting, for a link that may, in the header corner beside it', async () => {
		render(GroupPage, { data: linkedPage({ public: true, listed: true }) as never });
		await expect.element(manageButton()).toBeVisible();
		const header = page.getByRole('region', { name: 'Group', exact: true }).element();
		expect(header.querySelector('a[href$="/events/new"]')).not.toBeNull();
		expect(header.contains(manageButton().element())).toBe(true);
	});
});
