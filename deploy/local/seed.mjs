// Seeds a local test network (deploy/local/snowglobe.yml) with groups to look around in: two groups
// at the group host with names, descriptions and pictures, public events posted as each group, a
// members-only event, a member who may post, a member who joined from atmo, and a request to join
// that waits for an admin. Every account is the network's own, made up by snowglobe.
//
//   npx @openmeet/snowglobe@0.8.0 run -f deploy/local/snowglobe.yml --app atmo -- node deploy/local/seed.mjs
//
// It drives atmo and the group host's console in a headless Chromium (Playwright, from apps/web's
// node_modules: `pnpm --filter web exec playwright install chromium` once), as the people would, and
// calls the group host's own methods where a person would use its console. It needs atmo running at
// the network's address (deploy/local/README.md). It stops at the first thing that fails, saying
// what; it does not run twice on one network (the groups' handles are taken the second time).
//
// Settings: SEED_ACCOUNTS_ENV, the accounts file (default: the snowglobe's own accounts.env);
// SEED_CRON_SECRET, atmo's CRON_SECRET (default local-network-only); SEED_RESOLVE, an address every
// name of the network maps to in the browser, when the machine's DNS doesn't send them to it;
// SEED_CB_PORT, the loopback port the seed's own sign-in as a group listens on (default 29441).
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

const require = createRequire(new URL('../../apps/web/package.json', import.meta.url));
const { chromium } = require('playwright');
const { OAuthClient, MemoryStore } = require('@atcute/oauth-node-client');
const {
	CompositeDidDocumentResolver,
	LocalActorResolver,
	PlcDidDocumentResolver,
	WebDidDocumentResolver,
	WellKnownHandleResolver
} = require('@atcute/identity-resolver');

// ---------- settings, from `snowglobe run --app atmo` ----------
const need = (n) => {
	const v = process.env[n]?.trim();
	if (!v) throw new Error(`${n} is not set: run this under \`snowglobe run --app atmo --\``);
	return v;
};
const origin = (u) => new URL(u).origin;
const ATMO = origin(need('OAUTH_PUBLIC_URL'));
const HOST = origin(need('GROUP_HOST_URL'));
const HOST_DID = `did:web:${new URL(HOST).hostname}`;
const PLC = origin(need('PUBLIC_PLC_URL'));
const ALPHA = origin(need('SPACES_PDS_URL'));
const DOMAIN = new URL(ATMO).hostname.replace(/^[^.]+\.app\./, '');
const GROUP_DOMAIN = new URL(HOST).hostname;
const GLOBE = DOMAIN.split('.')[0];
const CRON_SECRET = process.env.SEED_CRON_SECRET?.trim() || 'local-network-only';
const CB_PORT = Number(process.env.SEED_CB_PORT?.trim() || 29441);

function dataDir() {
	const xdg = process.env.XDG_DATA_HOME;
	if (xdg && path.isAbsolute(xdg)) return path.join(xdg, 'snowglobe');
	if (process.platform === 'win32')
		return path.join(
			process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'),
			'snowglobe'
		);
	return path.join(os.homedir(), '.local', 'share', 'snowglobe');
}
const ACCOUNTS_FILE =
	process.env.SEED_ACCOUNTS_ENV?.trim() || path.join(dataDir(), GLOBE, 'accounts.env');
const accounts = Object.fromEntries(
	fs
		.readFileSync(ACCOUNTS_FILE, 'utf8')
		.split(/\r?\n/)
		.filter((l) => l.includes('='))
		.map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1).replace(/^['"]|['"]$/g, '')])
);
const person = (name, prefix, pds) => {
	const p = {
		name,
		pds,
		handle: accounts[`${prefix}_HANDLE`],
		did: accounts[`${prefix}_DID`],
		password: accounts[`${prefix}_PASSWORD`]
	};
	if (!p.handle || !p.password) throw new Error(`no ${prefix} in ${ACCOUNTS_FILE}`);
	return p;
};
const ALICE = person('alice', 'ALICE', ALPHA);
const BOB = person('bob', 'BOB', ALPHA);
const MALLORY = person('mallory', 'MALLORY', ALPHA);
const DANA = person('dana', 'DANA_BETA', `https://beta.${DOMAIN}`);
const CAROL = person('carol', 'CAROL_REGULAR', `https://regular.${DOMAIN}`);

const secrets = [ALICE, BOB, MALLORY, DANA, CAROL].map((p) => p.password);
const mask = (s) => secrets.reduce((t, x) => t.split(x).join('<password>'), String(s));
const log = (...a) => console.log(mask(a.join(' ')));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let stepName = '';
async function step(name, fn) {
	stepName = name;
	log(`- ${name}`);
	await fn();
}

// ---------- plain calls ----------
async function getJson(url, init) {
	const res = await fetch(url, init);
	const text = await res.text();
	let body = null;
	try {
		body = JSON.parse(text);
	} catch {
		// not JSON
	}
	return { status: res.status, body, text };
}
async function until(read, want, tries = 40, every = 500) {
	let last;
	for (let i = 0; i < tries; i++) {
		last = await read();
		if (want(last)) return { ok: true, last };
		await sleep(every);
	}
	return { ok: false, last };
}
/** One ingest cycle, as the Worker's timer sends it. */
async function runCron() {
	await fetch(`${ATMO}/api/cron`, {
		method: 'POST',
		headers: { 'X-Cron-Secret': CRON_SECRET, 'content-type': 'application/json' }
	}).catch(() => {});
}
async function pdsSession(who) {
	const r = await getJson(`${who.pds}/xrpc/com.atproto.server.createSession`, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ identifier: who.handle, password: who.password })
	});
	if (r.status !== 200) throw new Error(`createSession for ${who.name} answered ${r.status}`);
	return r.body.accessJwt;
}
async function serviceAuth(who, lxm) {
	const jwt = await pdsSession(who);
	const q = new URLSearchParams({ aud: HOST_DID, lxm });
	const r = await getJson(`${who.pds}/xrpc/com.atproto.server.getServiceAuth?${q}`, {
		headers: { authorization: `Bearer ${jwt}` }
	});
	if (r.status !== 200) throw new Error(`getServiceAuth for ${who.name} answered ${r.status}`);
	return r.body.token;
}
/** The host's createGroup, as the founder's PDS vouches for it: a public group whose declaration
 *  the host writes. `stewards` are its first admins beside the founder. */
async function createGroup(founder, label, displayName, description, joinPolicy, stewards = []) {
	const handle = `${label}.${GROUP_DOMAIN}`;
	const token = await serviceAuth(founder, 'org.atgrp.internal.createGroup');
	const made = await getJson(`${HOST}/xrpc/org.atgrp.internal.createGroup`, {
		method: 'POST',
		headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
		body: JSON.stringify({
			handle,
			displayName,
			description,
			joinPolicy,
			metaPublicRead: true,
			...(stewards.length ? { stewards: stewards.map((did) => ({ did })) } : {})
		})
	});
	if (made.status !== 200)
		throw new Error(`createGroup ${handle} answered ${made.status} ${made.text.slice(0, 200)}`);
	return { did: made.body.did, handle, name: displayName };
}

// ---------- the browser ----------
const browser = await chromium.launch({
	args: process.env.SEED_RESOLVE
		? [`--host-resolver-rules=MAP *.${DOMAIN} ${process.env.SEED_RESOLVE}`]
		: []
});
const pages = {};
async function pageFor(who) {
	const context = await browser.newContext({ ignoreHTTPSErrors: true, timezoneId: 'America/New_York' });
	// The console's handle field asks the host for suggestions, which it asks a service on the
	// public network; none is here.
	await context.route('**/xrpc/org.atgrp.internal.searchActors?*', (route) =>
		route.fulfill({ json: { actors: [] } })
	);
	const page = await context.newPage();
	page.setDefaultTimeout(30_000);
	pages[who] = page;
	return page;
}
const settle = (page) => page.waitForLoadState('networkidle', { timeout: 30_000 }).catch(() => {});
const hydrated = (page) =>
	page
		.locator('html[data-hydrated]')
		.waitFor({ state: 'attached', timeout: 30_000 })
		.catch(() => {});

/** Goes through the pages a click led to (the PDS's sign-in and consent, the group host's
 *  console) until `done(url)`. */
async function through(page, who, done) {
	for (let i = 0; i < 150; i++) {
		const u = new URL(page.url());
		if (done(u)) return;
		if (u.origin === HOST) {
			if (await page.locator('#recovery').count().catch(() => 0)) {
				await page.click('#continue');
				await page.locator('#recovery').waitFor({ state: 'detached', timeout: 45_000 });
				continue;
			}
			const approve = page.getByRole('button', { name: /^sign it in as/i }).first();
			if (await approve.isVisible().catch(() => false)) {
				await sleep(2000);
				await approve.click();
				await sleep(1000);
				continue;
			}
			const back = page.getByRole('link', { name: /go back to the app/i });
			if (await back.isVisible().catch(() => false)) {
				await back.click();
				await sleep(1000);
				continue;
			}
			// the approval page has no header, so take the last Sign in button on the page
			const signIn = page.getByRole('button', { name: /^sign in$/i }).last();
			if (
				(await signIn.isVisible().catch(() => false)) &&
				(await page.getByText(/sign in first/i).count().catch(() => 0))
			) {
				await hydrated(page);
				await signIn.click();
				const dialog = page.getByRole('dialog', { name: 'Sign in with your Atmosphere account' });
				const handle = dialog.getByRole('combobox', { name: 'Handle' });
				await handle.fill(who.handle);
				await handle.press('Enter');
				await sleep(1500);
				continue;
			}
		}
		const pw = page.locator('input[name=password]');
		if (await pw.isVisible().catch(() => false)) {
			const user = page.locator('input[name=username]');
			if ((await user.count()) && (await user.isEditable()) && !(await user.inputValue()))
				await user.fill(who.handle);
			await pw.fill(who.password);
			await page.locator('button[type=submit]').last().click();
			await sleep(800);
			continue;
		}
		const allow = page.getByRole('button', { name: /^(accept|authorize|allow(?! atmo))/i }).first();
		if (u.origin !== ATMO && (await allow.isVisible().catch(() => false))) {
			await allow.click({ timeout: 10_000 });
			await sleep(800);
			continue;
		}
		await sleep(400);
	}
	throw new Error(`${who.name} is stuck at ${page.url().split('?')[0]}`);
}

/** A person's own browser, signed in to atmo through their PDS. */
async function signInToAtmo(who) {
	const page = await pageFor(who.name);
	await page.goto(ATMO, { waitUntil: 'networkidle', timeout: 90_000 });
	await page.getByRole('button', { name: /^log in$/i }).first().click();
	await page.locator('input[name=handle]').last().fill(who.handle);
	await page.getByRole('button', { name: /^log in/i }).last().click();
	await page.getByRole('button', { name: /^continue to log in/i }).click({ timeout: 15_000 });
	await page.waitForURL((u) => u.origin !== ATMO, { timeout: 30_000 });
	await through(page, who, (u) => u.origin === ATMO);
	await settle(page);
	return page;
}
/** Signs `who` in at the group host's console, in their own browser. */
async function consoleSignIn(page, who) {
	await page.goto(HOST, { waitUntil: 'networkidle' });
	const button = page.getByRole('button', { name: /^sign in$/i }).last();
	if (!(await button.isVisible().catch(() => false))) return;
	await hydrated(page);
	await button.click();
	const dialog = page.getByRole('dialog', { name: 'Sign in with your Atmosphere account' });
	const handle = dialog.getByRole('combobox', { name: 'Handle' });
	await handle.fill(who.handle);
	await handle.press('Enter');
	await page.waitForURL((u) => u.origin !== HOST, { timeout: 30_000 });
	await through(page, who, (u) => u.origin === HOST && !/oauth|callback/.test(u.pathname));
	await settle(page);
}

// A picture, made here: a 64-pixel square in two colours split on the diagonal.
function picture([r1, g1, b1], [r2, g2, b2], size = 64) {
	const table = Array.from({ length: 256 }, (_, n) => {
		let c = n;
		for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		return c >>> 0;
	});
	const crc = (buf) => {
		let c = 0xffffffff;
		for (const b of buf) c = table[(c ^ b) & 0xff] ^ (c >>> 8);
		return (c ^ 0xffffffff) >>> 0;
	};
	const chunk = (type, data) => {
		const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
		const out = Buffer.alloc(body.length + 8);
		out.writeUInt32BE(data.length, 0);
		body.copy(out, 4);
		out.writeUInt32BE(crc(body), body.length + 4);
		return out;
	};
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(size, 0);
	ihdr.writeUInt32BE(size, 4);
	ihdr.set([8, 2, 0, 0, 0], 8);
	const rows = [];
	for (let y = 0; y < size; y++) {
		const row = Buffer.alloc(1 + size * 3);
		for (let x = 0; x < size; x++)
			row.set(x + y < size ? [r1, g1, b1] : [r2, g2, b2], 1 + x * 3);
		rows.push(row);
	}
	return Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		chunk('IHDR', ihdr),
		chunk('IDAT', zlib.deflateSync(Buffer.concat(rows))),
		chunk('IEND', Buffer.alloc(0))
	]);
}
/** Gives a group a picture with its console's Picture setting, as its admin. */
async function setPicture(page, g, bytes) {
	const settings = `${HOST}/g/${g.handle}/settings`;
	await page.goto(settings, { waitUntil: 'networkidle' });
	await hydrated(page);
	await page
		.locator(
			'button[popovertarget="picture-avatar"]:not([popovertargetaction="hide"]):not(#picture-avatar *)'
		)
		.click();
	const dialog = page.locator('#picture-avatar');
	await dialog
		.locator('input[name=file]')
		.setInputFiles({ name: `${g.handle.split('.')[0]}.png`, mimeType: 'image/png', buffer: bytes });
	await dialog.locator('button[type=submit]').click();
	await settle(page);
	const served = await until(
		async () => {
			await page.goto(settings, { waitUntil: 'networkidle' });
			return page.locator(`img[src*="/img/${g.did}/"]`).count();
		},
		(n) => n > 0,
		10,
		1000
	);
	if (!served.ok) throw new Error(`${g.handle}: the console does not show its new picture`);
}

const groupUrl = (g) => `${ATMO}/groups/${g.did}`;
/** Approves atmo to post for the group, from /groups, as `who`. */
async function approvePosting(page, who, g) {
	await page.goto(`${ATMO}/groups`, { waitUntil: 'networkidle' });
	await hydrated(page);
	if (!(await page.locator('#group-link').isVisible()))
		await page.getByText(/^post events for a group that isn.t listed here\?$/i).click();
	await page.fill('#group-link', g.handle);
	await page.getByRole('button', { name: /^approve posting$/i }).click();
	await page.waitForURL((u) => u.origin !== ATMO, { timeout: 30_000 });
	await through(page, who, (u) => u.origin === ATMO);
	await settle(page);
	await page.goto(groupUrl(g), { waitUntil: 'networkidle' });
	const can = await page.getByRole('link', { name: /^post an event$/i }).first();
	if (!(await can.isVisible().catch(() => false)))
		throw new Error(`${g.handle}: after approving posting, ${who.name}'s page offers no "Post an event"`);
}
/** Posts an event as the group from its new-event page: Public, or Members only. Tomorrow's date
 *  plus `days`, at the editor's default time. */
async function postEvent(page, g, name, { membersOnly = false, image = null, days = 0 } = {}) {
	await page.goto(`${groupUrl(g)}/events/new`, { waitUntil: 'networkidle' });
	const field = page.locator('main [contenteditable=true]').first();
	await field.waitFor({ timeout: 60_000 });
	const choice = page.getByRole('radio', {
		name: membersOnly ? 'Members only' : 'Public',
		exact: true
	});
	if ((await choice.count()) && (await choice.getAttribute('aria-checked')) !== 'true')
		await choice.click();
	await field.click();
	await page.keyboard.type(name);
	await page.getByRole('button', { name: /^start date/i }).click();
	for (let i = 0; i <= days; i++) await page.keyboard.press('ArrowRight');
	await page.keyboard.press('Enter');
	if (image) {
		await page
			.locator('input[type=file][accept="image/*"]')
			.first()
			.setInputFiles({ name: 'event.png', mimeType: 'image/png', buffer: image });
		await sleep(800);
		if (await page.getByRole('dialog').isVisible().catch(() => false)) {
			const ok = page.getByRole('button', { name: /^(done|apply|save|use|crop|confirm)/i }).last();
			if (await ok.isVisible().catch(() => false)) await ok.click();
			await sleep(500);
		}
	}
	await page.getByRole('button', { name: /^publish/i }).click();
	await page.waitForURL((u) => !u.pathname.endsWith('/events/new'), { timeout: 60_000 });
	await settle(page);
	const refused = await page.getByRole('alert').allInnerTexts().catch(() => []);
	if (new URL(page.url()).pathname.endsWith('/new'))
		throw new Error(`${g.handle}: "${name}" was not saved: ${refused.join(' ')}`);
}
/** From the group's page, as an admin with a posting approval: turns members-only events on, which
 *  makes the group's calendar at the host and asks the admin to approve once more. */
async function turnOnMembersOnly(page, who, g) {
	await page.goto(groupUrl(g), { waitUntil: 'networkidle' });
	await hydrated(page);
	const tools = page.getByRole('region', { name: 'Group', exact: true }).getByRole('button', {
		name: /^posting tools$/i
	});
	if (await tools.count()) await tools.click();
	const turnOn = page.getByRole('button', { name: /^turn on members-only events$/i });
	await turnOn.click();
	if (
		await page
			.waitForURL((u) => u.origin !== ATMO, { timeout: 30_000 })
			.then(() => true)
			.catch(() => false)
	)
		await through(page, who, (u) => u.origin === ATMO);
	await settle(page);
	// The page says so in a notice: "Done. Members-only events are on for ‹group›."
	const on = await page
		.getByText(/members-only events are on for/i)
		.first()
		.waitFor({ timeout: 20_000 })
		.then(() => true)
		.catch(() => false);
	if (!on) {
		const said = (await page.locator('main').innerText().catch(() => '')).replace(/\s+/g, ' ');
		throw new Error(`${g.handle}: members-only events did not turn on: ${said.slice(0, 300)}`);
	}
}
/** On a group's page: "Join this group" (which first asks the person's server for what joining
 *  takes), then, for a group whose admins decide, "Ask to join" with a message. */
async function join(page, who, g, message) {
	await page.goto(groupUrl(g), { waitUntil: 'networkidle' });
	await hydrated(page);
	const first = page.getByRole('button', { name: /^join this group$/i });
	if (await first.count()) {
		await first.click();
		await page.waitForURL((u) => u.origin !== ATMO, { timeout: 30_000 });
		await through(page, who, (u) => u.origin === ATMO);
		await settle(page);
	}
	if (message === undefined) {
		const member = await page
			.getByRole('region', { name: 'Group', exact: true })
			.getByRole('button', { name: /^your membership\b/i })
			.waitFor({ timeout: 30_000 })
			.then(() => true)
			.catch(() => false);
		if (!member) throw new Error(`${who.name} did not become a member of ${g.handle}`);
		return;
	}
	await page.getByRole('button', { name: /^ask to join$/i }).waitFor({ timeout: 20_000 });
	await page.fill('#join-message', message);
	await page.getByRole('button', { name: /^ask to join$/i }).click();
	const sent = await page
		.getByText(/request sent/i)
		.first()
		.waitFor({ timeout: 30_000 })
		.then(() => true)
		.catch(() => false);
	if (!sent) throw new Error(`${who.name}'s request to join ${g.handle} was not sent`);
}
/** Lets a person in at the host, as the group's admin would: a membership record in the group's
 *  members space, written as the group by a session of the seed's own that the admin approves once
 *  at the console. A request they made is then settled. */
async function admitAtHost(page, admin, g, did) {
	const app = new OAuthClient({
		metadata: { redirect_uris: [`http://127.0.0.1:${CB_PORT}/cb`], scope: ADMIN_SCOPE },
		actorResolver: new LocalActorResolver({
			handleResolver: new WellKnownHandleResolver(),
			didDocumentResolver: new CompositeDidDocumentResolver({
				methods: {
					plc: new PlcDidDocumentResolver({ apiUrl: PLC }),
					web: new WebDidDocumentResolver()
				}
			})
		}),
		stores: { sessions: new MemoryStore(), states: new MemoryStore({ ttl: 600_000 }) }
	});
	const { url } = await app.authorize({
		target: { type: 'account', identifier: g.did },
		scope: ADMIN_SCOPE
	});
	let cb = null;
	const server = http.createServer((rq, rs) => {
		cb = new URL(rq.url, `http://127.0.0.1:${CB_PORT}`);
		rs.end('ok');
	});
	await new Promise((resolve, reject) => {
		server.once('error', reject);
		server.listen(CB_PORT, '127.0.0.1', resolve);
	});
	try {
		await page.goto(url.toString(), { waitUntil: 'load', timeout: 60_000 });
		await through(page, admin, () => cb !== null);
	} finally {
		await new Promise((r) => server.close(r));
	}
	const { session } = await app.callback(cb.searchParams);
	const res = await session.handle('/xrpc/com.atproto.space.createRecord', {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({
			space: `at:space/${g.did}/org.atgrp.members/self`,
			repo: g.did,
			collection: 'org.atgrp.membership',
			rkey: did,
			record: { $type: 'org.atgrp.membership', roles: ['member'], createdAt: new Date().toISOString() }
		})
	});
	if (!res.ok) throw new Error(`admitting ${did} answered ${res.status} ${await res.text()}`);
}
const ADMIN_SCOPE = 'atproto include:org.atgrp.authManageAdmin include:org.atgrp.authManageMembers';

// ---------- the seed ----------
const HILL = { label: 'hillwalkers', name: 'Hill walkers' };
const DALE = { label: 'dalesupper', name: 'Dale supper club' };
const at = (g) => `${g.label}.${GROUP_DOMAIN}`;
// getGroup takes a DID, so resolve the group's handle first
const hillDid = await getJson(
	`${HOST}/xrpc/com.atproto.identity.resolveHandle?${new URLSearchParams({ handle: at(HILL) })}`
);
const taken =
	hillDid.status === 200 && hillDid.body?.did
		? await getJson(
				`${HOST}/xrpc/org.atgrp.internal.getGroup?${new URLSearchParams({ group: hillDid.body.did })}`
			)
		: hillDid;
if (taken.status === 200) {
	log(`${at(HILL)} is already at the host: this network is seeded. Nothing done.`);
	await browser.close();
	process.exit(0);
}

const made = {};
try {
	await step('alice makes two groups at the group host; bob is a second admin of the supper club', async () => {
		made.hill = await createGroup(
			ALICE,
			HILL.label,
			HILL.name,
			'Weekend walks on the hills, all paces. Anyone can join.',
			'open'
		);
		made.dale = await createGroup(
			ALICE,
			DALE.label,
			DALE.name,
			'A monthly supper in the dale. The admins say yes to new members.',
			'approval',
			[BOB.did]
		);
	});
	const alice = await signInToAtmo(ALICE);
	const aliceConsole = await pageFor('alice-console');
	await step('alice gives both groups a picture at the console', async () => {
		await consoleSignIn(aliceConsole, ALICE);
		await setPicture(aliceConsole, made.hill, picture([0x2f, 0x6f, 0x5e], [0xe8, 0xb0, 0x4a]));
		await setPicture(aliceConsole, made.dale, picture([0x7a, 0x2e, 0x3b], [0xf2, 0xe3, 0xc9]));
	});
	await step('alice approves posting for both groups in atmo', async () => {
		await approvePosting(alice, ALICE, made.hill);
		await approvePosting(alice, ALICE, made.dale);
	});
	await step('alice posts three public events as the groups', async () => {
		await postEvent(alice, made.hill, 'Ridge walk', {
			image: picture([0x4a, 0x7f, 0xb5], [0xd9, 0xe8, 0xf5], 96)
		});
		await postEvent(alice, made.hill, 'Evening valley loop', { days: 3 });
		await postEvent(alice, made.dale, 'Harvest supper', { days: 5 });
	});
	await step('alice turns members-only events on for the supper club and posts one', async () => {
		await turnOnMembersOnly(alice, ALICE, made.dale);
		await postEvent(alice, made.dale, 'Members supper: menu tasting', {
			membersOnly: true,
			days: 2
		});
	});
	const bob = await signInToAtmo(BOB);
	await step('bob joins the hill walkers from atmo', async () => {
		await join(bob, BOB, made.hill);
	});
	const dana = await signInToAtmo(DANA);
	await step('dana asks to join the supper club, and waits for an admin', async () => {
		await join(dana, DANA, made.dale, 'I make a good crumble.');
	});
	const mallory = await signInToAtmo(MALLORY);
	await step('mallory asks to join the supper club too; alice lets her in at the host', async () => {
		await join(mallory, MALLORY, made.dale, 'Hello from down the valley.');
		await admitAtHost(aliceConsole, ALICE, made.dale, MALLORY.did);
		// Her page then sees she was let in, and writes her confirmation.
		await mallory.goto(groupUrl(made.dale), { waitUntil: 'networkidle' });
	});
	await step("atmo's index hears of it all", async () => {
		for (let i = 0; i < 3; i++) {
			await runCron();
			await sleep(2000);
		}
	});
} catch (e) {
	log(`FAILED at "${stepName}": ${e instanceof Error ? e.message : e}`);
	await browser.close();
	process.exit(1);
}
await browser.close();

log('');
log(`Seeded. atmo: ${ATMO}  group host: ${HOST}`);
log(`  ${made.hill.name}  ${groupUrl(made.hill)}  (@${made.hill.handle}, open)`);
log(`  ${made.dale.name}  ${groupUrl(made.dale)}  (@${made.dale.handle}, admins approve)`);
log('Sign in with a handle and its password (the accounts file has them):');
for (const p of [ALICE, BOB, MALLORY, DANA, CAROL]) log(`  ${p.name.padEnd(8)} ${p.handle}`);
log(`Passwords: ${ACCOUNTS_FILE} (<NAME>_PASSWORD; dana's is DANA_BETA_, carol's CAROL_REGULAR_).`);
