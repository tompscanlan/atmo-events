// Walk checks on a seeded globe's atmo, acting as the seeded people (seed.mjs) in a real
// browser. Run through seed.sh, which supplies the logins:
//
//   deploy/snowglobe/seed.sh <globe> walk.mjs
//
// Each check prints PASS or FAIL with what it saw; exit 0 when all pass. Writes nothing
// lasting: a refused sign-in makes nothing.
//
//   w1  jojo signs in to atmo and presses Deny access at their own account server: the
//       browser comes back to atmo, nothing along the way answers 5xx, and jojo is not
//       signed in
//   w2  jojo starts a group at the group host and presses Deny access at their own account
//       server: the browser comes back to atmo's create page with its error, nothing along
//       the way answers 5xx (the host's sign-in callback included), and no group is made
//   w3  jojo asks to join the Book Circle, which takes members by approval: jojo is left
//       waiting, not a member; its organizer approves from the members page; jojo is then a
//       member. jojo leaves at the end, so the group is as it was
//
// SEED_DEVICE runs the same checks from an emulated phone (seed.mjs).

import {
	ATMO,
	DOMAIN,
	GROUPS,
	asPerson,
	closeBrowser,
	didOf,
	groupPage,
	handleOf,
	log,
	membersPage,
	rowOf,
	newContext,
	ownPdsPages,
	shot,
	where,
	withAccess
} from './seed.mjs';

const results = [];
function check(id, ok, detail) {
	results.push(ok);
	log(`${ok ? 'PASS' : 'FAIL'}  ${id}: ${detail}`);
}

const atmoHost = new URL(ATMO).host;
const onAtmo = (page) => new URL(page.url()).host === atmoHost;

/** Every 5xx a page's requests got, anywhere on the way. */
function watch5xx(context) {
	const bad = [];
	context.on('response', (r) => {
		if (r.status() >= 500) {
			const u = new URL(r.url());
			bad.push(`${r.status()} ${u.host}${u.pathname}`);
		}
	});
	return bad;
}

async function w1() {
	const context = await newContext();
	const bad = watch5xx(context);
	const page = await context.newPage();
	try {
		await page.goto(`${ATMO}/`, { waitUntil: 'networkidle' });
		await page.getByRole('button', { name: /log ?in/i }).first().click();
		const input = page.locator('input[name=handle]');
		await input.waitFor({ timeout: 10_000 });
		await input.fill(handleOf('jojo'));
		await input.press('Enter');
		// atmo asks which permissions to request before it sends the person to their server.
		await page.getByRole("button", { name: /continue to log in/i }).click({ timeout: 10_000 });
		await page.waitForURL((u) => u.host !== atmoHost, { timeout: 20_000 });
		await ownPdsPages(page, 'jojo', async () => onAtmo(page), { refuse: true });
		await page.waitForLoadState('networkidle');
		const loginShown = await page
			.getByRole('button', { name: /log ?in/i })
			.first()
			.isVisible()
			.catch(() => false);
		check(
			'w1 deny at sign-in',
			onAtmo(page) && bad.length === 0 && loginShown,
			`ended at ${where(page)}, 5xx ${JSON.stringify(bad)}, signed out ${loginShown}`
		);
	} catch (e) {
		await shot(page, 'w1');
		check('w1 deny at sign-in', false, `${e.message} (at ${where(page)})`);
	} finally {
		await context.close();
	}
}

async function w2() {
	const label = `cancel${Date.now().toString(36)}`;
	const context = await asPerson('jojo');
	const bad = watch5xx(context);
	const page = await context.newPage();
	try {
		await page.goto(`${ATMO}/groups/create`, { waitUntil: 'networkidle' });
		await page.fill('#group-name', 'Cancelled group');
		await page.getByRole('button', { name: 'Create group' }).click();
		await page.waitForURL((u) => u.host !== atmoHost, { timeout: 30_000 });
		await page.waitForSelector('input[name=handle]', { timeout: 30_000 });
		await page.fill('input[name=label]', label);
		await page.fill('input[name=handle]', handleOf('jojo'));
		await page.click('button');
		await ownPdsPages(page, 'jojo', async () => onAtmo(page), { refuse: true });
		await page.waitForLoadState('networkidle');
		const url = new URL(page.url());
		const res = await fetch(`https://${label}.gh.${DOMAIN}/.well-known/atproto-did`).catch(
			() => null
		);
		const made = !!res?.ok && (await res.text()).trim().startsWith('did:');
		check(
			'w2 deny at group create',
			url.pathname === '/groups/create' &&
				url.searchParams.has('error') &&
				bad.length === 0 &&
				!made,
			`ended at ${where(page)} (error shown: ${url.searchParams.has('error')}), 5xx ${JSON.stringify(bad)}, group ${label} made ${made}`
		);
	} catch (e) {
		await shot(page, 'w2');
		check('w2 deny at group create', false, `${e.message} (at ${where(page)})`);
	} finally {
		await page.close();
	}
}

/** jojo's standing on a group page, by what it offers. */
async function standing(page) {
	const seen = (role, name) => page.getByRole(role, { name }).first().isVisible().catch(() => false);
	if (await seen('button', /^Your membership/)) return 'member';
	if (await seen('button', /^(Withdraw request|Cancel request)$/)) return 'waiting';
	if (await seen('button', /^(Join|Join this group|Ask to join|Request to join)$/)) return 'outside';
	return 'unclear';
}

/** Waits for the page, reloaded, to show `want`; the standing it last saw. */
async function waitStanding(page, want, ms = 20_000) {
	let now = await standing(page);
	for (const end = Date.now() + ms; now !== want && Date.now() < end; ) {
		await page.waitForTimeout(1000);
		await page.reload({ waitUntil: 'networkidle' });
		now = await standing(page);
	}
	return now;
}

async function w3() {
	const g = 'books';
	const organizer = GROUPS.find((x) => x.key === g).organizer;
	const seen = [];
	let page;
	try {
		page = await groupPage('jojo', g);
		const before = await standing(page);
		seen.push(`before ${before}`);
		if (before !== 'outside') throw new Error(`jojo is already ${before} in ${g}`);
		// Up to four presses: a message box first, the account server's grant, then the send.
		for (let press = 0; press < 4; press++) {
			const b = page.getByRole('button', { name: /^(Join|Join this group|Ask to join|Request to join)$/ }).last();
			if (!(await b.isVisible().catch(() => false))) break;
			await b.click();
			await page.waitForTimeout(2500);
			if (!onAtmo(page)) await ownPdsPages(page, 'jojo', async () => onAtmo(page));
			await page.waitForLoadState('networkidle');
			if ((await standing(page)) !== 'outside') break;
		}
		const asked = await waitStanding(page, 'waiting');
		seen.push(`asked ${asked}`);

		const members = await membersPage(organizer, g);
		const row = rowOf(members, 'Asking to join', 'jojo');
		const listed = (await row.count()) > 0;
		seen.push(`listed for ${organizer} ${listed}`);
		if (listed) {
			await row.getByRole('button', { name: 'Approve' }).click();
			await row.waitFor({ state: 'detached', timeout: 20_000 }).catch(() => {});
		}
		await members.close();

		const after = await waitStanding(page, 'member');
		seen.push(`after ${after}`);
		check(
			'w3 approval-only join',
			asked === 'waiting' && listed && after === 'member',
			seen.join(', ')
		);
	} catch (e) {
		if (page) await shot(page, 'w3');
		check('w3 approval-only join', false, `${e.message}; ${seen.join(', ')}`);
	} finally {
		// Put jojo back outside the group, whatever got done.
		if (page) {
			const now = await standing(page);
			if (now === 'waiting') {
				await page.getByRole('button', { name: /^(Withdraw request|Cancel request)$/ }).first().click();
			} else if (now === 'member') {
				await page.getByRole('button', { name: /^Your membership/ }).click();
				await page.getByRole('button', { name: 'Leave group' }).click();
				const confirm = page.getByRole('dialog').getByRole('button', { name: /leave/i }).last();
				if (await confirm.isVisible({ timeout: 3000 }).catch(() => false)) await confirm.click();
			}
			if (now === 'waiting' || now === 'member') log(`  w3 undo from ${now} -> ${await waitStanding(page, 'outside')}`);
			await page.close();
		}
	}
}

try {
	await w1();
	// w2 (a denied group create at atmo's form) is gone: atmo no longer creates groups.
	await w3();
} finally {
	await closeBrowser();
}
const failed = results.filter((ok) => !ok).length;
log(`\n${results.length - failed}/${results.length} pass against ${ATMO}`);
process.exit(failed ? 1 : 0);
