// A walk of atmo's public groups against a real group host on a local test network: browse, a
// group's page, join, ask, cancel, leave, approve posting at the host, post, edit, delete, and
// remove the approval; then members-only events. Not part of the app or its tests; run by hand
// against a built Worker already serving on the network: e2e/walk/run-walk.sh and its README.
//
// Settings, all from the environment (the network's own settings; nothing here prints a password):
//   WALK_ATMO, WALK_PLC, WALK_PDS, WALK_HOST, WALK_HOST_DID, WALK_DOMAIN
//   ALICE_/BOB_/CAROL_ HANDLE, DID, PASSWORD
//   WALK_CRON_FILE   a file holding the Worker's CRON_SECRET
//   WALK_EVIDENCE    a folder for state kept between runs, and a folder per run under runs/
//   WALK_ONLY        sections or step names to run, comma separated (setup always runs what it
//                    still needs)
//   WALK_FRESH=1     forget kept state (groups, browser sign-ins) and start over
//   WALK_HEADED=1    show the browser
//   WALK_VIDEO=0     no video of each browser
//   WALK_APP_REV, WALK_APP_BRANCH   what was walked, for the run's own record
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(new URL('../package.json', import.meta.url));
const { chromium } = require('playwright');
const { OAuthClient, MemoryStore } = await import('@atcute/oauth-node-client');
const G = await import('@atmo-dev/groups');
const { createSpaceRepo, parseSpaceUri, spaceUri, spaceRecordUri } = await import('@atmo-dev/groups/space');

// ---------- settings ----------
const need = (n) => {
	const v = process.env[n]?.trim();
	if (!v) throw new Error(`${n} is not set`);
	return v;
};
const ATMO = new URL(need('WALK_ATMO')).origin;
const PLC = new URL(need('WALK_PLC')).origin;
const PDS = new URL(need('WALK_PDS')).origin;
const HOST = new URL(need('WALK_HOST')).origin;
const HOST_DID = need('WALK_HOST_DID');
const DOMAIN = need('WALK_DOMAIN');
if (!/^[a-z][a-z0-9]{0,30}\.local\.snowglobe\.at$/.test(DOMAIN)) throw new Error('not a local network');
const EVIDENCE = need('WALK_EVIDENCE');
fs.mkdirSync(EVIDENCE, { recursive: true });
const CRON_SECRET = fs.readFileSync(need('WALK_CRON_FILE'), 'utf8').trim();
const ONLY = (process.env.WALK_ONLY ?? '')
	.split(',')
	.map((s) => s.trim())
	.filter(Boolean);
const person = (name) => ({
	name,
	handle: need(`${name.toUpperCase()}_HANDLE`),
	did: need(`${name.toUpperCase()}_DID`),
	password: need(`${name.toUpperCase()}_PASSWORD`)
});
const ALICE = person('alice');
const BOB = person('bob');
const CAROL = person('carol');
const EVENTS = 'community.lexicon.calendar.event';

// ---------- state kept between runs ----------
const FRESH = process.env.WALK_FRESH === '1';
const STATE_FILE = path.join(EVIDENCE, 'state.json');
if (FRESH) {
	for (const f of fs.readdirSync(EVIDENCE))
		if (f === 'state.json' || f.startsWith('browser-')) fs.rmSync(path.join(EVIDENCE, f));
}
const S = fs.existsSync(STATE_FILE) ? JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) : {};
const keep = () => fs.writeFileSync(STATE_FILE, JSON.stringify(S, null, '\t'));
S.run ??= Date.now().toString(36);
const RUN = S.run;
/** Every group the walk has made, kept across WALK_FRESH: their calendars may hold the test
 *  accounts' answers from earlier runs. */
const GROUPS_FILE = path.join(EVIDENCE, 'walk-groups.json');
const madeGroups = fs.existsSync(GROUPS_FILE) ? JSON.parse(fs.readFileSync(GROUPS_FILE, 'utf8')) : [];
function remember(g) {
	if (!g?.did || madeGroups.some((x) => x.did === g.did)) return;
	madeGroups.push({ did: g.did, handle: g.handle, run: RUN });
	fs.writeFileSync(GROUPS_FILE, JSON.stringify(madeGroups, null, '\t'));
}

// ---------- this run's own folder: its log, pictures and record, apart from every other run ----------
const STARTED = new Date();
const RUN_DIR = path.join(EVIDENCE, 'runs', STARTED.toISOString().replace(/[:.]/g, '-'));
fs.mkdirSync(RUN_DIR, { recursive: true });
fs.writeFileSync(path.join(EVIDENCE, 'latest.txt'), RUN_DIR + '\n');

// ---------- log, masked ----------
const secrets = [ALICE, BOB, CAROL].map((p) => p.password).concat(CRON_SECRET).filter(Boolean);
const JWT = /eyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]*/g;
const mask = (s) => secrets.reduce((t, x) => t.split(x).join('<hidden>'), String(s)).replace(JWT, '<jwt>');
const LOG = path.join(RUN_DIR, 'walk.log');
const log = (...a) => {
	const line = mask(a.join(' '));
	console.log(line);
	fs.appendFileSync(LOG, line + '\n');
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
let CURRENT = null;
/** Pictures are numbered in the order they are taken, across the run. */
let shots = 0;
const nextShot = () => String(++shots).padStart(2, '0');
const slugOf = (s) => String(s ?? 'walk').replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '').slice(0, 80);
/** The page a step last opened or went to: where a failed check's picture is taken. */
let lastPage = null;
/** A failed check's picture and page text, still being saved; the step waits for them. */
const pending = [];
/** How much of a check's text the log shows; a failed check keeps the whole of it in a file. */
const SHOWN_OK = 300;
const SHOWN_FAILED = 600;
function check(label, ok, detail) {
	const full = detail === undefined ? '' : mask(detail);
	const r = { step: CURRENT, label, ok: Boolean(ok), detail: full };
	results.push(r);
	let more = '';
	if (!ok) {
		const base = `${nextShot()}-fail-${slugOf(CURRENT)}`;
		r.text = `${base}.txt`;
		r.shot = `${base}.png`;
		// The check's own text now, so a crash later can't lose it; the page's picture and text next.
		fs.writeFileSync(
			path.join(RUN_DIR, r.text),
			[`step: ${r.step}`, `check: ${label}`, '', "--- the check's text ---", full || '(none)', ''].join('\n')
		);
		pending.push(savePageOfFailure(r, lastPage));
		more = full.length > SHOWN_FAILED ? ` … (the whole text: ${r.text})` : '';
	}
	const shown = ok ? SHOWN_OK : SHOWN_FAILED;
	log(`  ${ok ? 'ok  ' : 'FAIL'} ${label}${full ? `  [${full.slice(0, shown)}${more}]` : ''}`);
	return Boolean(ok);
}
/** Beside a failed check's text: where the page was, all it said, and its picture. */
async function savePageOfFailure(r, page) {
	try {
		if (!page || page.isClosed()) {
			r.shot = null;
			return;
		}
		const u = new URL(page.url());
		await page.screenshot({ path: path.join(RUN_DIR, r.shot), fullPage: true }).catch(() => (r.shot = null));
		const says = await page.locator('body').innerText({ timeout: 5_000 }).catch((e) => `(unread: ${e.message.split('\n')[0]})`);
		fs.appendFileSync(path.join(RUN_DIR, r.text), mask(['--- the page ---', `${u.origin}${u.pathname}`, '', says, ''].join('\n')));
	} catch (e) {
		r.shot = null;
		log(`       the page of a failed check was not saved: ${e.message.split('\n')[0]}`);
	}
}
/** Waits for failed checks' pictures, so they show the page as it failed, not as the step went on. */
const failuresSaved = () => (pending.length ? Promise.all(pending.splice(0)) : Promise.resolve());
const note = (...a) => log(`       note: ${a.join(' ')}`);
const steps = [];
const step = (section, name, fn) => steps.push({ section, name, fn });
/** What each step that ran did, in order, for the run's index: when, how long, its pictures, and
 *  which browsers it used. */
const ran = [];
const ranNow = () => ran.at(-1);

// ---------- plain requests ----------
async function getJson(url, init) {
	const res = await fetch(url, init);
	const text = await res.text();
	let body = {};
	try {
		body = JSON.parse(text);
	} catch {
		// not JSON
	}
	return { status: res.status, body, text };
}
async function pdsSession(who) {
	const r = await getJson(`${PDS}/xrpc/com.atproto.server.createSession`, {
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
	const r = await getJson(`${PDS}/xrpc/com.atproto.server.getServiceAuth?${q}`, {
		headers: { authorization: `Bearer ${jwt}` }
	});
	if (r.status !== 200) throw new Error(`getServiceAuth for ${lxm} answered ${r.status} ${r.text.slice(0, 200)}`);
	return r.body.token;
}
/** One of the host's own methods, as `who`'s PDS vouches for them. */
async function hostCall(who, nsid, body) {
	const token = await serviceAuth(who, nsid);
	return getJson(`${HOST}/xrpc/${nsid}`, {
		method: 'POST',
		headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
		body: JSON.stringify(body)
	});
}
async function createGroup(founder, label, displayName, joinPolicy) {
	const handle = `${label}.${new URL(HOST).hostname}`;
	const made = await hostCall(founder, 'org.atgrp.internal.createGroup', {
		handle,
		displayName,
		description: `A made-up walking group, run ${RUN}.`,
		joinPolicy
	});
	if (made.status !== 200) throw new Error(`createGroup answered ${made.status} ${made.text.slice(0, 300)}`);
	return { did: made.body.did, handle, name: displayName, joinPolicy };
}
/** The group's public records of a collection, read at the host with no sign-in. */
async function groupRecords(did, collection) {
	const q = new URLSearchParams({ repo: did, collection, limit: '100' });
	const r = await getJson(`${HOST}/xrpc/com.atproto.repo.listRecords?${q}`);
	return r.status === 200 ? (r.body.records ?? []) : { status: r.status, text: r.text.slice(0, 200) };
}
async function runCron() {
	const r = await fetch(`${ATMO}/api/cron`, { method: 'POST', headers: { 'X-Cron-Secret': CRON_SECRET, 'Content-Type': 'application/json' } });
	return r.status;
}
async function until(read, want, tries = 30, every = 1000) {
	let last;
	for (let i = 0; i < tries; i++) {
		last = await read();
		if (want(last)) return last;
		await sleep(every);
	}
	return last;
}

// ---------- the package, as the walk's own app: admin acts no page of atmo's offers ----------
const groups = G.createGroups({ fetch, plcUrl: PLC, dohUrl: null, timeoutMs: 20_000 });
const adminClients = new Map();
/** A session as the group for an admin, a loopback client approved with the host's own
 *  approveAuthorization as that member (the call its console makes). */
async function adminFor(group, who = ALICE) {
	const key = `${group.did}/${who.name}`;
	if (adminClients.has(key)) return adminClients.get(key);
	const scope = ['atproto', G.GROUP_META_READ_SCOPE, G.GROUP_MEMBERS_READ_SCOPE, G.GROUP_MANAGE_ADMIN_SCOPE].join(' ');
	const client = new OAuthClient({
		metadata: { redirect_uris: ['http://127.0.0.1/callback'], scope },
		actorResolver: {
			resolve: async (actor) => {
				if (actor !== group.did) throw new Error('only the group is resolved');
				return { did: group.did, handle: 'handle.invalid', pds: HOST };
			}
		},
		stores: { sessions: new MemoryStore(), states: new MemoryStore() }
	});
	const { url } = await client.authorize({ target: { type: 'account', identifier: group.did }, scope });
	const requestUri = url.searchParams.get('request_uri');
	const approved = await hostCall(who, 'org.atgrp.internal.approveAuthorization', { requestUri, group: group.did });
	if (approved.status !== 200) throw new Error(`approveAuthorization answered ${approved.status} ${approved.text.slice(0, 200)}`);
	const { session } = await client.callback(new URL(approved.body.redirectUrl).searchParams);
	const asGroup = groups.group(
		{ did: session.did, handle: (pathname, init) => session.handle(pathname, init) },
		{ origin: HOST }
	);
	adminClients.set(key, asGroup);
	return asGroup;
}
/** A person acting as themselves through the package, with their password session. */
async function personFor(who) {
	const jwt = await pdsSession(who);
	return groups.person({
		did: who.did,
		handle: (pathname, init = {}) =>
			fetch(new URL(pathname, PDS), { ...init, headers: { ...init.headers, authorization: `Bearer ${jwt}` } })
	});
}

// ---------- the proxy's 504s, told apart from atmo's own 5xx ----------
// On Docker Desktop the network's proxy (nginx) answers 504 in bursts, mostly for script chunks;
// the page then shows SvelteKit's error page or a dynamic import fails, and the next click is
// lost. That is the proxy's doing, not atmo's: a page load that meets it is reloaded, at most
// PROXY_RELOADS times, and every reload is logged. A 5xx atmo itself sends for a page or a remote
// call is never reloaded away: it fails the step.
const PROXY_RELOADS = 3;
/** Each page's signs of proxy trouble, in order; a load looks at those since it started. */
const trouble = new WeakMap();
const troubleOf = (page) => {
	if (!trouble.has(page)) trouble.set(page, []);
	return trouble.get(page);
};
/** Responses still being told apart (their body is read for that); a load waits for them. */
const classifying = new Set();
/** atmo's own 5xx for a page or a remote call during the step now running. */
let appErrors = [];
/** Every sign of proxy trouble and every reload for it, for the run's record. */
const proxySeen = [];
const proxyReloads = [];
const IMPORT_FAILED =
	/failed to fetch dynamically imported module|importing a module script failed|error loading dynamically imported module|unable to preload css/i;
/** nginx's own 502, 503 or 504 page (it ends `<hr><center>nginx…</center>`), not an answer of
 *  atmo's, which may send a 502 or 503 itself. An unread body is atmo's. */
const fromProxy = (status, body) => [502, 503, 504].includes(status) && typeof body === 'string' && /<center>nginx/i.test(body);
function proxyTrouble(key, page, what) {
	troubleOf(page).push(what);
	proxySeen.push({ step: CURRENT, page: key, what });
	log(`       [${key}] [proxy] ${what}`);
}
/** Sorts a 5xx from atmo or the host into the proxy's (reloaded) and atmo's own (fails the step). */
async function onServerError(key, page, r) {
	const u = new URL(r.url());
	const what = `${r.status()} ${r.request().method()} ${u.origin}${u.pathname}`;
	if (u.origin === HOST) return log(`       [${key}] ${what}`);
	// A script chunk is a file the build made; a 5xx for one is the way there, whatever it says.
	if (u.pathname.startsWith('/_app/immutable/')) return proxyTrouble(key, page, `${what} (a script chunk)`);
	const body = await r.text().catch(() => null);
	if (fromProxy(r.status(), body)) return proxyTrouble(key, page, `${what} (the proxy's own answer)`);
	log(`       [${key}] ${what}`);
	const kind = u.pathname.startsWith('/_app/remote') ? 'remote call' : r.request().resourceType() === 'document' ? 'page' : 'request';
	appErrors.push({ page: key, what: `${what} (a ${kind})`, body: body === null ? '(body unread)' : body.slice(0, 4_000) });
}

// ---------- browsers ----------
const browser = await chromium.launch({ headless: process.env.WALK_HEADED !== '1' });
const pages = {};
const storageFile = (key) => path.join(EVIDENCE, `browser-${key}.json`);
// A video of each browser, from when it opens until it closes (WALK_VIDEO=0: none). Playwright
// writes it when the browser closes; it is then named for the order it opened in and whose it is.
const VIDEO_DIR = path.join(RUN_DIR, 'video');
let videoOn = process.env.WALK_VIDEO !== '0';
/** Each browser opened: whose, when, and its video once kept. */
const videos = [];
const VIEWPORT = { width: 1100, height: 900 };
async function newContext(options) {
	if (videoOn) {
		try {
			return await browser.newContext({ ...options, recordVideo: { dir: VIDEO_DIR, size: VIEWPORT } });
		} catch (e) {
			videoOn = false;
			log(`       no video this run: ${e.message.split('\n')[0]}`);
		}
	}
	return browser.newContext(options);
}
/** Closes a person's browser, keeping its video. */
async function closePage(key) {
	const page = pages[key];
	if (!page) return;
	delete pages[key];
	const video = page.video();
	await page.context().close().catch(() => {});
	const seen = videos.find((v) => v.page === page);
	if (!seen) return;
	seen.closed = Date.now();
	seen.page = null;
	if (!video) return;
	try {
		fs.renameSync(await video.path(), path.join(VIDEO_DIR, seen.file));
		seen.kept = true;
	} catch (e) {
		log(`       the video of ${key}'s browser was not kept: ${e.message.split('\n')[0]}`);
	}
}
async function pageFor(key, { fresh = false } = {}) {
	await failuresSaved();
	ranNow()?.browsers.add(key);
	if (pages[key] && !fresh) return (lastPage = pages[key]);
	if (pages[key]) await closePage(key);
	const file = storageFile(key);
	const context = await newContext({
		ignoreHTTPSErrors: true,
		viewport: VIEWPORT,
		...(fs.existsSync(file) && !fresh ? { storageState: file } : {})
	});
	// The console's handle field asks a typeahead service on the real network; none is here.
	await context.route('**/xrpc/org.atgrp.internal.searchActors?*', (route) => route.fulfill({ json: { actors: [] } }));
	const page = await context.newPage();
	page.setDefaultTimeout(30_000);
	page.on('pageerror', (e) => {
		log(`       [${key}] browser error: ${e.message.slice(0, 200)}`);
		if (IMPORT_FAILED.test(e.message)) proxyTrouble(key, page, `a failed import: ${e.message.split('\n')[0]}`);
	});
	page.on('console', (m) => {
		if (m.type() === 'error' && IMPORT_FAILED.test(m.text())) proxyTrouble(key, page, `a failed import: ${m.text().split('\n')[0]}`);
	});
	page.on('requestfailed', (q) => {
		const u = new URL(q.url());
		if (u.origin === ATMO && u.pathname.startsWith('/_app/immutable/') && q.failure()?.errorText !== 'net::ERR_ABORTED')
			proxyTrouble(key, page, `${q.failure()?.errorText ?? 'failed'} GET ${u.origin}${u.pathname} (a script chunk)`);
	});
	page.on('response', (r) => {
		const o = new URL(r.url()).origin;
		if (r.status() < 500 || (o !== ATMO && o !== HOST)) return;
		const sorting = onServerError(key, page, r).catch((e) => log(`       [${key}] a 5xx unread: ${e.message}`));
		classifying.add(sorting);
		sorting.finally(() => classifying.delete(sorting));
	});
	pages[key] = page;
	lastPage = page;
	videos.push({
		key,
		page,
		opened: Date.now(),
		closed: null,
		kept: false,
		file: `${String(videos.length + 1).padStart(2, '0')}-${key}.webm`
	});
	return page;
}
const saveBrowser = (key) => pages[key]?.context().storageState({ path: storageFile(key) });
const settle = (page) => page.waitForLoadState('networkidle', { timeout: 30_000 }).catch(() => {});
// The host's console marks its page once its script has run; atmo's pages have no such mark, so
// for them a settled network and a short pause stand in.
const hydrated = (page) =>
	new URL(page.url()).origin === HOST
		? page.locator('html[data-hydrated]').waitFor({ state: 'attached', timeout: 8_000 }).catch(() => {})
		: sleep(400);
const text = async (page, sel = 'body') =>
	(await page.locator(sel).first().innerText({ timeout: 15_000 }).catch(() => '')).replace(/\s+/g, ' ');
async function shot(page, slug) {
	await failuresSaved();
	const name = `${nextShot()}-${slug}.png`;
	const file = path.join(RUN_DIR, name);
	const taken = await page.screenshot({ path: file, fullPage: true }).then(() => true, () => false);
	if (taken) ranNow()?.shots.push(name);
	return file;
}
/** What a page shows, for the log: where it is, its buttons and links' names, and its words. */
async function describe(page, label) {
	const buttons = await page
		.getByRole('button')
		.evaluateAll((els) => els.map((e) => (e.innerText || e.getAttribute('aria-label') || '').trim()).filter(Boolean))
		.catch(() => []);
	log(`       ${label}: at ${page.url().split('?')[0]}`);
	log(`       ${label}: buttons: ${[...new Set(buttons)].join(' | ').slice(0, 500)}`);
	log(`       ${label}: says: ${(await text(page, 'main')).slice(0, 900) || (await text(page)).slice(0, 900)}`);
}
/** Loads `url` and answers its status. Reloads it while the proxy, not atmo, spoiled the load. */
const goto = async (page, url) => {
	await failuresSaved();
	lastPage = page;
	const where = url.split('?')[0];
	for (let reload = 0; ; reload++) {
		const since = troubleOf(page).length;
		const res = await page.goto(url, { waitUntil: 'networkidle', timeout: 90_000 }).catch((e) => {
			log(`       goto ${url}: ${e.message.split('\n')[0]}`);
			return null;
		});
		await hydrated(page);
		await Promise.all([...classifying]);
		const status = res?.status();
		const seen = troubleOf(page).slice(since);
		const errorPage = await page.getByText(/a little turbulence/i).first().isVisible().catch(() => false);
		if (!seen.length) {
			// With no sign of the proxy's, an error page is atmo's own: left for the step to see.
			if (errorPage) log(`       atmo's error page at ${where} (${status}), with no proxy trouble seen: not reloaded`);
			return status;
		}
		const why = seen.join('; ') + (errorPage ? '; the error page shows' : '');
		if (reload >= PROXY_RELOADS) {
			log(`       [proxy] still spoiled after ${PROXY_RELOADS} reloads of ${where}: going on as it is`);
			proxyReloads.push({ step: CURRENT, url: where, why, outcome: 'gave up' });
			return status;
		}
		log(`       [proxy] ${where}: reload ${reload + 1} of ${PROXY_RELOADS}`);
		proxyReloads.push({ step: CURRENT, url: where, why, outcome: `reload ${reload + 1} of ${PROXY_RELOADS}` });
		await sleep(1_000 * (reload + 1));
	}
};

/** Drives the pages a click led to (the PDS's sign-in and consent, the group host's console) until
 *  `done(url)`. `seen` collects what each outside page said, for the log. */
async function through(page, who, done, { seen = [] } = {}) {
	await failuresSaved();
	let lastUrl = '';
	for (let i = 0; i < 150; i++) {
		const u = new URL(page.url());
		if (done(u)) return seen;
		const here = `${u.origin}${u.pathname}`;
		if (here !== lastUrl) {
			lastUrl = here;
			if (u.origin !== ATMO) {
				await sleep(700);
				seen.push({ at: here, says: (await text(page)).slice(0, 700) });
			}
		}
		if (u.origin === HOST) {
			if (await page.locator('#recovery').count().catch(() => 0)) {
				await page.click('#continue').catch(() => {});
				await sleep(800);
				continue;
			}
			const approve = page.getByRole('button', { name: /^(sign it in as|approve|allow|authorize|continue as)/i }).first();
			if (await approve.isVisible().catch(() => false)) {
				await sleep(1500);
				seen.push({ at: `${here} (approval)`, says: (await text(page)).slice(0, 1200) });
				await shot(page, `host-approval-${who.name}`);
				await approve.click().catch(() => {});
				await sleep(1000);
				continue;
			}
			const back = page.getByRole('link', { name: /go back to the app|back to/i }).first();
			if (await back.isVisible().catch(() => false)) {
				seen.push({ at: `${here} (back link)`, says: (await text(page)).slice(0, 700) });
				await back.click().catch(() => {});
				await sleep(1000);
				continue;
			}
			const signIn = page.getByRole('button', { name: /^sign in$/i }).first();
			if (await signIn.isVisible().catch(() => false)) {
				await hydrated(page);
				await signIn.click().catch(() => {});
				await sleep(500);
				const handle = page.getByRole('dialog').getByRole('combobox').first().or(page.getByRole('dialog').getByRole('textbox').first());
				if (await handle.first().isVisible().catch(() => false)) {
					await handle.first().fill(who.handle);
					await handle.first().press('Enter');
				}
				await sleep(1500);
				continue;
			}
		}
		const pw = page.locator('input[name=password]');
		if (await pw.isVisible().catch(() => false)) {
			const user = page.locator('input[name=username]');
			if ((await user.count()) && (await user.isEditable().catch(() => false)) && !(await user.inputValue()))
				await user.fill(who.handle);
			await pw.fill(who.password);
			await page.locator('button[type=submit]').last().click();
			await sleep(800);
			continue;
		}
		const btn = page.getByRole('button', { name: /^(accept|authorize|allow(?! atmo))/i }).first();
		if (u.origin !== ATMO && u.origin !== HOST && (await btn.isVisible().catch(() => false))) {
			seen.push({ at: `${here} (consent)`, says: (await text(page)).slice(0, 1500) });
			await btn.click({ timeout: 10_000 }).catch(() => {});
			await sleep(800);
			continue;
		}
		await sleep(400);
	}
	await shot(page, `stuck-${who.name}`);
	await describe(page, 'stuck');
	throw new Error(`stuck for ${who.name} at ${page.url().split('?')[0]}`);
}
const logSeen = (seen) => {
	for (const s of seen) log(`       outside: ${s.at}: ${s.says.slice(0, 600)}`);
};

const signedInAs = async (page) => {
	// The account menu is there only for someone signed in.
	return page.getByRole('button', { name: /^account menu$/i }).isVisible().catch(() => false);
};
/** A person's own browser, signed in to atmo through their PDS; kept between runs. */
async function signInToAtmo(who, { fresh = false } = {}) {
	const page = await pageFor(who.name, { fresh });
	await goto(page, ATMO);
	if (await signedInAs(page)) return page;
	await page.getByRole('button', { name: /^log in$/i }).first().click();
	await page.locator('input[name=handle]').last().fill(who.handle);
	await page.getByRole('button', { name: /^log in/i }).last().click();
	const cont = page.getByRole('button', { name: /^continue to log in/i });
	await cont.waitFor({ timeout: 15_000 });
	S.loginDialog ??= (await text(page, '[role=dialog]')).slice(0, 900);
	await shot(page, `login-dialog-${who.name}`);
	await cont.click();
	await page.waitForURL((u) => u.origin !== ATMO, { timeout: 30_000 });
	const seen = await through(page, who, (u) => u.origin === ATMO);
	S.consent ??= seen.find((s) => /consent/.test(s.at))?.says;
	await settle(page);
	await hydrated(page);
	await saveBrowser(who.name);
	keep();
	return page;
}
const groupUrl = (g) => `${ATMO}/groups/${g.did}`;

// ====================================================================================
// setup
// ====================================================================================
step('setup', 'the-network-answers', async () => {
	const health = await getJson(`${HOST}/xrpc/_health`);
	check('the group host answers, and says its version', health.status === 200, health.text);
	const home = await fetch(ATMO);
	check('atmo answers at its https name on the network', home.status === 200, home.status);
	const meta = await getJson(`${ATMO}/oauth/group/client-metadata.json`);
	check(
		"the client that signs in as a group is served, with this site's callback",
		meta.status === 200 && meta.body.redirect_uris?.[0] === `${ATMO}/oauth/group/callback`,
		`${meta.status} ${meta.body.client_id} scope: ${meta.body.scope}`
	);
	const person = await getJson(`${ATMO}/oauth-client-metadata.json`);
	check("a person's sign-in client is served", person.status === 200, `scope: ${person.body.scope}`);
	S.personScope = person.body.scope;
	keep();
});

// Starting over: the old groups are forgotten, so their answers go now, before anything is read.
if (FRESH) step('setup', 'clear-earlier-answers', () => clearEarlierAnswersStep());

step('setup', 'alice-makes-two-groups-at-the-host', async () => {
	if (!S.g1) S.g1 = await createGroup(ALICE, `hill${RUN}`, `Hill walkers ${RUN}`, 'approval');
	if (!S.g2) S.g2 = await createGroup(ALICE, `dale${RUN}`, `Dale riders ${RUN}`, 'open');
	keep();
	remember(S.g1);
	remember(S.g2);
	check('a group that takes members by request', Boolean(S.g1.did), `${S.g1.handle} ${S.g1.did}`);
	check('a group open to all', Boolean(S.g2.did), `${S.g2.handle} ${S.g2.did}`);
	const cron = await runCron();
	check("atmo's scheduled job runs", cron === 200, cron);
});

// ====================================================================================
// browse, signed out
// ====================================================================================
step('browse', 'the-groups-page-signed-out', async () => {
	const page = await pageFor('visitor');
	// The list is read from the network's stream of records, which the scheduled job takes in.
	let says = '';
	for (let i = 0; i < 6; i++) {
		await goto(page, `${ATMO}/groups?${new URLSearchParams({ server: HOST })}`);
		says = await text(page, 'main');
		if (says.includes(S.g1.name) && says.includes(S.g2.name)) break;
		await runCron();
	}
	await goto(page, `${ATMO}/groups`);
	const front = await text(page, 'main');
	await shot(page, 'groups-signed-out');
	await describe(page, 'groups');
	note(`the groups page, signed out: ${front.slice(0, 500)}`);
	const byHost = `${ATMO}/groups?${new URLSearchParams({ server: HOST })}`;
	await goto(page, byHost);
	const hostSays = await text(page, 'main');
	await shot(page, 'groups-at-the-host');
	// By its name once atmo has read the group's page for someone, by its address until then.
	const listed = (g) => hostSays.includes(g.name) || hostSays.includes(g.handle);
	check("the host's own list has both", listed(S.g1) && listed(S.g2), hostSays);
	note(`listed by name: ${[S.g1, S.g2].filter((g) => hostSays.includes(g.name)).map((g) => g.name).join(', ') || 'neither'}`);
	await goto(page, `${ATMO}/groups?${new URLSearchParams({ q: S.g1.handle })}`);
	const found = await text(page, 'main');
	check('searching for its address finds the group', found.includes(S.g1.name), found);
});

step('browse', 'a-group-page-signed-out', async () => {
	const page = await pageFor('visitor');
	const status = await goto(page, groupUrl(S.g1));
	const says = await text(page, 'main');
	await shot(page, 'group-page-visitor');
	await describe(page, 'group page');
	check('the group page answers 200', status === 200, status);
	check('it shows the name and handle', says.includes(S.g1.name) && says.includes(S.g1.handle));
	check('it offers "Sign in to join"', await page.getByRole('button', { name: /^sign in to join$/i }).isVisible().catch(() => false));
	check('it offers no posting to a visitor', !/approve posting|post an event|posting tools/i.test(says));
	const byHandle = await goto(page, `${ATMO}/groups/${S.g1.handle}`);
	check('its handle address shows the same group', byHandle === 200 && (await text(page, 'main')).includes(S.g1.name), `${byHandle} ${page.url()}`);
	const asProfile = await goto(page, `${ATMO}/p/${S.g1.handle}`);
	check('/p/<group handle> lands on the group page', new URL(page.url()).pathname.startsWith('/groups/'), `${asProfile} ${page.url()}`);
	const none = await goto(page, `${ATMO}/groups/did:plc:aaaaaaaaaaaaaaaaaaaaaaaa`);
	check('a made-up group answers 404', none === 404, none);
	const person = await goto(page, `${ATMO}/groups/${CAROL.handle}`);
	check("a person's handle is no group (404)", person === 404, person);
});

// ====================================================================================
// join, ask, cancel, leave
// ====================================================================================
step('join', 'bob-signs-in', async () => {
	const page = await signInToAtmo(BOB, { fresh: FRESH });
	check('bob is signed in to atmo', await signedInAs(page));
	if (S.loginDialog) note(`the login dialog said: ${S.loginDialog}`);
	if (S.consent) note(`his server's consent page said: ${S.consent.slice(0, 900)}`);
});

step('join', 'bob-asks-with-a-message-and-cancels', async () => {
	const page = await signInToAtmo(BOB);
	await goto(page, groupUrl(S.g1));
	await describe(page, 'bob at the group');
	const first = page.getByRole('button', { name: /^join this group$/i });
	if (await first.isVisible().catch(() => false)) {
		note('the page asks him to allow acting in groups first');
		await first.click();
		await page.waitForURL((u) => u.origin !== ATMO, { timeout: 30_000 });
		logSeen(await through(page, BOB, (u) => u.origin === ATMO));
		await settle(page);
		await hydrated(page);
	}
	const ask = page.getByRole('button', { name: /^ask to join$/i });
	check('the page offers "Ask to join", with a message box', (await ask.isVisible().catch(() => false)) && (await page.locator('#join-message').isVisible().catch(() => false)));
	await page.fill('#join-message', 'I walk on Sundays');
	await ask.click();
	const sent = await page.getByText(/request sent/i).first().waitFor({ timeout: 30_000 }).then(() => true).catch(() => false);
	await shot(page, 'bob-request-sent');
	check('the page says the request was sent', sent, (await text(page, 'main')));
	const admin = await adminFor(S.g1);
	const waiting = await admin.listJoinRequests();
	check("the host's queue holds his request, with his message", waiting.items.some((r) => r.member === BOB.did && r.message === 'I walk on Sundays'), JSON.stringify(waiting.items.map((r) => [r.member, r.message])));
	await goto(page, groupUrl(S.g1));
	check('after a reload the request still shows as waiting', await page.getByText(/request sent/i).first().isVisible().catch(() => false));
	await goto(page, `${ATMO}/groups`);
	await shot(page, 'bob-groups-with-request');
	note(`his groups page: ${(await text(page, 'main')).slice(0, 500)}`);
	await goto(page, groupUrl(S.g1));
	await page.getByRole('button', { name: /^cancel request$/i }).click();
	const again = await page.getByRole('button', { name: /^ask to join$/i }).waitFor({ timeout: 30_000 }).then(() => true).catch(() => false);
	await shot(page, 'bob-request-cancelled');
	check('after "Cancel request" the page offers "Ask to join" again', again, (await text(page, 'main')));
	const after = await admin.listJoinRequests();
	check("the host's queue no longer holds it", !after.items.some((r) => r.member === BOB.did), JSON.stringify(after.items.map((r) => r.member)));
});

step('join', 'bob-asks-again-and-is-let-in', async () => {
	const page = await signInToAtmo(BOB);
	await goto(page, groupUrl(S.g1));
	await page.getByRole('button', { name: /^ask to join$/i }).click();
	await page.getByText(/request sent/i).first().waitFor({ timeout: 30_000 }).catch(() => {});
	const admin = await adminFor(S.g1);
	const membership = await admin.admit(BOB.did);
	check('an admin lets him in at the host (by script)', membership?.roles?.includes('member'), JSON.stringify(membership?.roles));
	await goto(page, groupUrl(S.g1));
	const says = await text(page, 'main');
	await shot(page, 'bob-let-in');
	check('his next visit says he is a member', /let you in|you're a member/i.test(says), says);
	check('"Your membership" is offered', await page.getByRole('button', { name: /^your membership/i }).isVisible().catch(() => false));
	const confirmed = await (await personFor(BOB)).listConfirmedGroups({ max: 50 }).catch((e) => ({ error: String(e) }));
	note(`his own account's confirmations: ${JSON.stringify(confirmed).slice(0, 400)}`);
	await goto(page, `${ATMO}/groups`);
	const list = await text(page, 'main');
	await shot(page, 'bob-your-groups');
	check('his groups page lists the group under his own', /your groups/i.test(list) && list.includes(S.g1.name), list);
});

step('join', 'bob-leaves', async () => {
	const page = await signInToAtmo(BOB);
	await goto(page, groupUrl(S.g1));
	await page.getByRole('button', { name: /^your membership/i }).click();
	await page.getByRole('button', { name: /^leave group$/i }).click();
	const dialog = page.getByRole('dialog', { name: /^leave /i });
	await dialog.waitFor({ timeout: 10_000 });
	note(`the leave dialog says: ${await text(page, '[role=dialog]')}`);
	await dialog.getByRole('button', { name: /^leave group$/i }).click();
	const left = await page.getByText(/you left the group/i).first().waitFor({ timeout: 30_000 }).then(() => true).catch(() => false);
	await shot(page, 'bob-left');
	check('the page says he left', left, (await text(page, 'main')));
	const member = await (await personFor(BOB)).isMember(S.g1.did).catch((e) => `error ${e}`);
	check('the host no longer has him as a member', member === false, member);
	// The page a moment later, and after a reload: what it offers someone who just left.
	await sleep(1500);
	note(`a moment later the page says: ${(await text(page, 'main')).slice(0, 260)}`);
	await goto(page, groupUrl(S.g1));
	const after = await text(page, 'main');
	check('after a reload the page offers "Ask to join", and no membership menu', /ask to join/i.test(after) && !/your membership/i.test(after), after);
});

step('join', 'bob-joins-the-open-group', async () => {
	const page = await signInToAtmo(BOB);
	await goto(page, groupUrl(S.g2));
	const join = page.getByRole('button', { name: /^join$/i });
	check('an open group offers "Join"', await join.isVisible().catch(() => false), (await text(page, 'main')));
	await join.click();
	const inNow = await page.getByText(/you're a member of this group now/i).first().waitFor({ timeout: 30_000 }).then(() => true).catch(() => false);
	await shot(page, 'bob-joined-open');
	check('the page says he is a member now', inNow, (await text(page, 'main')));
	const member = await (await personFor(BOB)).isMember(S.g2.did).catch((e) => `error ${e}`);
	check('the host has him as a member', member === true, member);
});

// ====================================================================================
// approve posting, post, edit, delete, remove the approval
// ====================================================================================
step('post', 'alice-signs-in-and-sees-the-offer', async () => {
	const page = await signInToAtmo(ALICE, { fresh: FRESH });
	check('alice is signed in to atmo', await signedInAs(page));
	await goto(page, groupUrl(S.g1));
	const first = page.getByRole('button', { name: /^join this group$|^allow/i }).first();
	if (await first.isVisible().catch(() => false)) {
		note(`the page asks her to allow acting in groups first: "${await first.innerText()}"`);
		await first.click();
		await page.waitForURL((u) => u.origin !== ATMO, { timeout: 30_000 });
		logSeen(await through(page, ALICE, (u) => u.origin === ATMO));
		await settle(page);
		await goto(page, groupUrl(S.g1));
	}
	const says = await text(page, 'main');
	await shot(page, 'alice-group-before-approval');
	await describe(page, 'alice at her group');
	check('the page says she is a member', /you're a member/i.test(says), says);
	check('it offers "Approve posting" at the foot', await page.getByRole('button', { name: /^approve posting$/i }).isVisible().catch(() => false));
});

step('post', 'alice-approves-posting-at-the-host', async () => {
	const page = await signInToAtmo(ALICE);
	await goto(page, groupUrl(S.g1));
	await page.getByRole('button', { name: /^approve posting$/i }).click();
	await page.waitForURL((u) => u.origin !== ATMO, { timeout: 30_000 });
	const seen = await through(page, ALICE, (u) => u.origin === ATMO);
	logSeen(seen);
	await settle(page);
	await hydrated(page);
	await saveBrowser('alice');
	await shot(page, 'alice-back-from-host');
	await describe(page, 'back from the host');
	check('she comes back to a new event for the group', new URL(page.url()).pathname === `/groups/${S.g1.did}/events/new`, page.url().split('?')[0] + ' ' + new URL(page.url()).search);
});

step('post', 'alice-posts-an-event-as-the-group', async () => {
	const page = await signInToAtmo(ALICE);
	if (new URL(page.url()).pathname !== `/groups/${S.g1.did}/events/new`) await goto(page, `${groupUrl(S.g1)}/events/new`);
	S.eventName = `Ridge walk ${RUN} ${Date.now().toString(36).slice(-3)}`;
	const field = page.locator('main [contenteditable=true]').first();
	await field.waitFor({ timeout: 60_000 });
	await field.click();
	await page.keyboard.type(S.eventName);
	await page.getByRole('button', { name: /^start date/i }).click();
	await page.keyboard.press('ArrowRight');
	await page.keyboard.press('Enter');
	await shot(page, 'alice-new-event');
	await describe(page, 'new event');
	const before = await groupRecords(S.g1.did, EVENTS);
	await page.getByRole('button', { name: /^publish/i }).click();
	const records = await until(
		() => groupRecords(S.g1.did, EVENTS),
		(r) => Array.isArray(r) && r.some((x) => x.value?.name === S.eventName),
		30
	);
	const made = Array.isArray(records) ? records.find((x) => x.value?.name === S.eventName) : null;
	check("the event is in the group's own repo at the host", Boolean(made), Array.isArray(records) ? `${records.length} events (${Array.isArray(before) ? before.length : '?'} before)` : JSON.stringify(records));
	if (made) {
		S.eventRkey = made.uri.split('/').pop();
		keep();
	}
	await settle(page);
	await shot(page, 'alice-after-publish');
	note(`after Publish she is at ${page.url().split('?')[0]}`);
	note(`the page says: ${(await text(page, 'main')).slice(0, 300)}`);
});

step('post', 'the-event-shows-for-everyone', async () => {
	const visitor = await pageFor('visitor');
	let says = '';
	for (let i = 0; i < 6; i++) {
		await runCron();
		await goto(visitor, groupUrl(S.g1));
		says = await text(visitor, 'main');
		if (says.includes(S.eventName)) break;
		await sleep(1500);
	}
	await shot(visitor, 'group-page-with-event');
	check("a visitor sees the event on the group's page", says.includes(S.eventName), says);
	const status = await goto(visitor, `${ATMO}/p/${S.g1.did}/e/${S.eventRkey}`);
	const event = await text(visitor, 'main');
	await shot(visitor, 'event-page-visitor');
	check('the event has its own page, hosted by the group', status === 200 && event.includes(S.eventName) && event.includes(S.g1.name), `${status} ${event}`);
	const page = await signInToAtmo(ALICE);
	await goto(page, groupUrl(S.g1));
	await shot(page, 'alice-group-linked');
	await describe(page, 'alice, linked');
	check('alice sees "Post an event" and "Posting tools"', (await page.getByRole('link', { name: /^post an event$/i }).or(page.getByRole('button', { name: /^post an event$/i })).first().isVisible().catch(() => false)) && (await page.getByRole('button', { name: /^posting tools$/i }).isVisible().catch(() => false)));
	check('and an Edit link on the event', await page.getByRole('link', { name: /^edit$/i }).first().isVisible().catch(() => false));
	await goto(page, `${ATMO}/groups`);
	await shot(page, 'alice-groups-linked');
	note(`her groups page: ${(await text(page, 'main')).slice(0, 600)}`);
});

step('post', 'alice-edits-the-event', async () => {
	const page = await signInToAtmo(ALICE);
	const status = await goto(page, `${groupUrl(S.g1)}/events/${S.eventRkey}/edit`);
	check('the edit page answers', status === 200, status);
	const field = page.locator('main [contenteditable=true]').first();
	await field.waitFor({ timeout: 60_000 });
	await describe(page, 'edit page');
	await field.click();
	await page.keyboard.press('Control+A');
	S.eventRenamed = `${S.eventName} at eight`;
	await page.keyboard.type(S.eventRenamed);
	await shot(page, 'alice-edit-event');
	await page.getByRole('button', { name: /^(save|update|publish)/i }).first().click();
	const records = await until(
		() => groupRecords(S.g1.did, EVENTS),
		(r) => Array.isArray(r) && r.some((x) => x.uri.endsWith(`/${S.eventRkey}`) && x.value?.name === S.eventRenamed),
		30
	);
	const now = Array.isArray(records) ? records.find((x) => x.uri.endsWith(`/${S.eventRkey}`)) : null;
	check("the group's record at the host carries the new name", now?.value?.name === S.eventRenamed, now?.value?.name ?? JSON.stringify(records));
	await settle(page);
	note(`after saving she is at ${page.url().split('?')[0]}`);
	const visitor = await pageFor('visitor');
	let says = '';
	for (let i = 0; i < 6; i++) {
		await runCron();
		await goto(visitor, groupUrl(S.g1));
		says = await text(visitor, 'main');
		if (says.includes(S.eventRenamed)) break;
		await sleep(1500);
	}
	check('a visitor sees the new name', says.includes(S.eventRenamed), says);
});

step('post', 'alice-deletes-the-event', async () => {
	const page = await signInToAtmo(ALICE);
	await goto(page, `${groupUrl(S.g1)}/events/${S.eventRkey}/edit`);
	await page.locator('main [contenteditable=true]').first().waitFor({ timeout: 60_000 });
	const del = page.getByRole('button', { name: /delete/i }).first();
	check('the edit page offers Delete', await del.isVisible().catch(() => false));
	await del.click();
	// The editor asks again in place: "Delete event" becomes a Cancel and a "Delete" beside it.
	const sure = page.getByRole('button', { name: /^delete$/i });
	await sure.waitFor({ timeout: 10_000 });
	await shot(page, 'alice-delete-asks-again');
	await sure.click();
	const records = await until(
		() => groupRecords(S.g1.did, EVENTS),
		(r) => Array.isArray(r) && !r.some((x) => x.uri.endsWith(`/${S.eventRkey}`)),
		30
	);
	check("the record is gone from the group's repo at the host", Array.isArray(records) && !records.some((x) => x.uri.endsWith(`/${S.eventRkey}`)), JSON.stringify(records));
	await settle(page);
	note(`after deleting she is at ${page.url().split('?')[0]}`);
	const visitor = await pageFor('visitor');
	let says = '';
	for (let i = 0; i < 6; i++) {
		await runCron();
		await goto(visitor, groupUrl(S.g1));
		says = await text(visitor, 'main');
		if (!says.includes(S.eventRenamed ?? S.eventName)) break;
		await sleep(1500);
	}
	await shot(visitor, 'group-page-after-delete');
	check("it is gone from the group's page", !says.includes(S.eventRenamed ?? S.eventName), says);
});

step('post', 'alice-removes-her-approval', async () => {
	const page = await signInToAtmo(ALICE);
	await goto(page, groupUrl(S.g1));
	await page.getByRole('button', { name: /^posting tools$/i }).click();
	const tools = page.getByRole('dialog', { name: /^posting tools for /i });
	await tools.waitFor({ timeout: 10_000 });
	note(`posting tools say: ${await text(page, '[role=dialog]')}`);
	await shot(page, 'alice-posting-tools');
	await tools.getByRole('button', { name: /^stop posting for this group$/i }).click();
	const ask = page.getByRole('dialog', { name: /^stop posting for /i });
	await ask.waitFor({ timeout: 10_000 });
	note(`the dialog says: ${await text(page, '[role=dialog]')}`);
	await ask.getByRole('button', { name: /^stop posting$/i }).click();
	await page.waitForURL((u) => u.pathname === '/groups', { timeout: 30_000 }).catch(() => {});
	await settle(page);
	await shot(page, 'alice-after-stop-posting');
	check('she lands on the groups page', new URL(page.url()).pathname === '/groups', page.url().split('?')[0]);
	await goto(page, groupUrl(S.g1));
	const says = await text(page, 'main');
	check('the group page offers "Approve posting" again, and no posting tools', (await page.getByRole('button', { name: /^approve posting$/i }).isVisible().catch(() => false)) && !/posting tools/i.test(says), says);
	const gone = await goto(page, `${groupUrl(S.g1)}/events/new`);
	note(`the new-event address now answers ${gone} at ${page.url().split('?')[0]}: ${(await text(page, 'main')).slice(0, 200)}`);
	check('the new-event address no longer shows an editor', !(await page.locator('main [contenteditable=true]').first().isVisible().catch(() => false)));
});

// ====================================================================================
// what the port changed: who may keep an approval, and where an approval may finish
// ====================================================================================
step('limits', 'a-plain-member-approves-and-is-told-their-role-does-not-post', async () => {
	const page = await signInToAtmo(BOB);
	await goto(page, groupUrl(S.g2));
	const offer = page.getByRole('button', { name: /^approve posting$/i });
	check('a member is offered "Approve posting"', await offer.isVisible().catch(() => false), (await text(page, 'main')));
	await offer.click();
	await page.waitForURL((u) => u.origin !== ATMO, { timeout: 30_000 });
	const seen = await through(page, BOB, (u) => u.origin === ATMO);
	logSeen(seen);
	await settle(page);
	await hydrated(page);
	await saveBrowser('bob');
	const says = await text(page, 'main');
	await shot(page, 'bob-cannot-post');
	note(`he comes back to ${page.url().split('?')[0]}${new URL(page.url()).search}`);
	check("the page says his role doesn't include posting events", /role/i.test(says) && /post/i.test(says), says);
	check('no posting tools, and no editor', !/posting tools/i.test(says) && !(await page.locator('main [contenteditable=true]').first().isVisible().catch(() => false)));
	await goto(page, `${ATMO}/groups`);
	note(`his groups page: ${(await text(page, 'main')).slice(0, 500)}`);
});

step('limits', 'someone-who-is-no-member-cannot-approve', async () => {
	const page = await signInToAtmo(CAROL, { fresh: FRESH });
	await goto(page, groupUrl(S.g1));
	const says = await text(page, 'main');
	check('the group page offers her no posting', !/approve posting/i.test(says), says);
	await goto(page, `${ATMO}/groups`);
	const fold = page.getByText(/^post events for a group that isn.t listed here\?$/i);
	if (!(await page.locator('#group-link').isVisible().catch(() => false))) await fold.click().catch(() => {});
	await page.fill('#group-link', S.g1.handle);
	await page.getByRole('button', { name: /^approve posting$/i }).click();
	await page.waitForURL((u) => u.origin !== ATMO || u.search !== '', { timeout: 30_000 }).catch(() => {});
	let seen = [];
	if (new URL(page.url()).origin !== ATMO) {
		seen = await through(page, CAROL, (u) => u.origin === ATMO).catch(async (e) => {
			note(`at the host: ${e.message}`);
			return [];
		});
		logSeen(seen);
	}
	await settle(page);
	const after = await text(page);
	await shot(page, 'carol-not-a-member');
	note(`she ends at ${page.url().split('?')[0]}${new URL(page.url()).origin === ATMO ? new URL(page.url()).search : ''}: ${after.slice(0, 500)}`);
	if (new URL(page.url()).origin !== ATMO) await goto(page, groupUrl(S.g1));
	else await goto(page, groupUrl(S.g1));
	check('she has no posting tools for the group', !/posting tools|post an event/i.test(await text(page, 'main')));
});

step('limits', 'a-return-with-no-start-in-this-browser-changes-nothing', async () => {
	const page = await signInToAtmo(ALICE);
	await goto(page, `${ATMO}/oauth/group/callback?state=made-up&code=made-up&iss=${encodeURIComponent(HOST)}`);
	const says = await text(page, 'main');
	await shot(page, 'alice-callback-without-start');
	check('the groups page says it took too long or came back to another browser', /took too long|different browser/i.test(says), `${page.url().split('?')[0]}${new URL(page.url()).search} ${says}`);
});

step('limits', 'sign-out-and-in-again', async () => {
	const page = await signInToAtmo(ALICE);
	await goto(page, ATMO);
	await page.getByRole('button', { name: /^account menu$/i }).click();
	await page.getByRole('menuitem', { name: /^sign out$/i }).click();
	const out = await page.getByRole('button', { name: /^log in$/i }).first().waitFor({ timeout: 30_000 }).then(() => true).catch(() => false);
	check('signing out leaves her signed out', out);
	await goto(page, groupUrl(S.g1));
	check('the group page then offers "Sign in to join"', await page.getByRole('button', { name: /^sign in to join$/i }).isVisible().catch(() => false));
	const again = await signInToAtmo(ALICE);
	check('she signs in again', await signedInAs(again));
});

// ====================================================================================
// members-only events, in the group's calendar `self`, shared with atmo.garden
// ====================================================================================
const CALENDAR = 'community.lexicon.calendar.collection';
const RSVP = 'community.lexicon.calendar.rsvp';
const EVENT_WRITE = `space:${CALENDAR}?collection=${EVENTS}`;
const calendarOf = (g) => spaceUri(g.did, CALENDAR, 'self');
/** A person's own repo in spaces, through their PDS with their password session. */
async function ownSpaces(who) {
	const jwt = await pdsSession(who);
	return createSpaceRepo({
		did: who.did,
		handle: (pathname, init = {}) =>
			fetch(new URL(pathname, PDS), { ...init, headers: { ...init.headers, authorization: `Bearer ${jwt}` } })
	});
}
/** What the host's index of the calendar holds, read as `who` (a member). */
async function calendarRecords(who, g, collection) {
	const p = await personFor(who);
	const all = [];
	let cursor;
	for (let i = 0; i < 5; i++) {
		const page = await p.listSpaceRecords(g.did, calendarOf(g), { collection, limit: 100, cursor });
		all.push(...page.records);
		cursor = page.cursor;
		if (!cursor) break;
	}
	return all;
}
/** `who`'s own answers to the event, from their own repo in the calendar. */
async function ownAnswers(who, g, rkey) {
	const repo = await ownSpaces(who);
	const { records } = await repo.list(calendarOf(g), RSVP, { max: 100 });
	const event = spaceRecordUri(calendarOf(g), g.did, EVENTS, rkey);
	const plain = `at://${g.did}/${EVENTS}/${rkey}`;
	return records.filter((r) => [event, plain].includes(r.value?.subject?.uri));
}
const keyOf = (uri) => uri.split('/').pop();
const tid = () => {
	// A TID as atproto writes one: microseconds since 1970 and a clock id, base32-sortable.
	const S32 = '234567abcdefghijklmnopqrstuvwxyz';
	let n = BigInt(Date.now()) * 1000n * 1024n + BigInt(Math.floor(Math.random() * 1024));
	let s = '';
	for (let i = 0; i < 13; i++) {
		s = S32[Number(n & 31n)] + s;
		n >>= 5n;
	}
	return s;
};
const moEventUrl = (g, rkey) => `${ATMO}/groups/${g.did}/events/${rkey}`;
/** On a page that asks for a permission first ("Allow …"), give it, and come back. */
async function allowIfAsked(page, who, url) {
	const allow = page.getByRole('button', { name: /^allow|^join this group$/i }).first();
	if (!(await allow.isVisible().catch(() => false))) return false;
	note(`${who.name} is asked first: "${await allow.innerText()}"`);
	await allow.click();
	await page.waitForURL((u) => u.origin !== ATMO, { timeout: 30_000 });
	logSeen(await through(page, who, (u) => u.origin === ATMO));
	await settle(page);
	await saveBrowser(who.name);
	await goto(page, url);
	return true;
}
async function typeEvent(page, name) {
	const field = page.locator('main [contenteditable=true]').first();
	await field.waitFor({ timeout: 60_000 });
	await field.click();
	await page.keyboard.type(name);
	await page.getByRole('button', { name: /^start date/i }).click();
	await page.keyboard.press('ArrowRight');
	await page.keyboard.press('Enter');
}
const choice = (page, name) =>
	page.getByRole('radio', { name }).or(page.getByRole('button', { name, exact: true })).first();

// ---------- answers left by earlier runs ----------
// The test accounts are the same every run, and their answers to earlier runs' members-only events
// stay. Your events shows six upcoming events, so old answers push this run's event off it. Before
// the members section (and at the start with WALK_FRESH), alice's and bob's RSVPs in the calendars
// of groups the walk made, and any public RSVP of theirs to such a group's event, are deleted.
// Nothing else is touched: only these test accounts' own records, on this local network.
const HOST_NAME = new URL(HOST).hostname;
const WALK_HANDLE = new RegExp(`^(hill|dale)([0-9a-z]{8})\\.${HOST_NAME.replace(/\./g, '\\.')}$`);
/** `hill<run>` or `dale<run>`, where the run is Date.now() in base 36 from the last year, as the
 *  walk names its groups; so `hillclimbers` is not one. */
function walkHandle(handle) {
	const m = WALK_HANDLE.exec(handle);
	if (!m) return false;
	const made = parseInt(m[2], 36);
	return made <= Date.now() && made > Date.now() - 366 * 24 * 3600 * 1000;
}
const walkGroupChecks = new Map();
/** Whether `did` is a group the walk made: remembered, or a group at this host under a handle only
 *  the walk gives (hill… or dale…), by its PLC document on this network. */
function isWalkGroup(did) {
	if (madeGroups.some((g) => g.did === did) || did === S.g1?.did || did === S.g2?.did) return Promise.resolve(true);
	if (!/^did:plc:[a-z2-7]{24}$/.test(did)) return Promise.resolve(false);
	if (!walkGroupChecks.has(did))
		walkGroupChecks.set(
			did,
			getJson(`${PLC}/${did}`)
				.then((r) => {
					if (r.status !== 200) return false;
					const pds = r.body.service?.find((x) => x.id === '#atproto_pds')?.serviceEndpoint;
					const handle = r.body.alsoKnownAs?.find((a) => a.startsWith('at://'))?.slice(5) ?? '';
					return Boolean(pds) && new URL(pds).origin === HOST && walkHandle(handle);
				})
				.catch(() => false)
		);
	return walkGroupChecks.get(did);
}
/** The calendar spaces `who`'s own server lists for them (those they have written in). */
async function listedCalendars(who, jwt) {
	const found = [];
	let cursor;
	for (let i = 0; i < 10; i++) {
		const q = new URLSearchParams({ spaceType: CALENDAR, limit: '100', ...(cursor ? { cursor } : {}) });
		const r = await getJson(`${PDS}/xrpc/com.atproto.space.listSpaces?${q}`, { headers: { authorization: `Bearer ${jwt}` } });
		if (r.status !== 200) {
			note(`${who.name}'s server listed no spaces (${r.status}); clearing only the groups the walk remembers`);
			break;
		}
		const spaces = Array.isArray(r.body.spaces) ? r.body.spaces : [];
		for (const e of spaces) if (typeof e?.space === 'string') found.push(e.space);
		cursor = r.body.cursor;
		if (!cursor || !spaces.length) break;
	}
	return found;
}
/** Deletes `who`'s answers in walk groups' calendars, and their public RSVPs to walk groups' events. */
async function clearEarlierAnswers(who) {
	const jwt = await pdsSession(who);
	const repo = await ownSpaces(who);
	const groupDids = new Set([...madeGroups.map((g) => g.did), S.g1?.did, S.g2?.did].filter(Boolean));
	for (const uri of await listedCalendars(who, jwt)) {
		// Either address form a server may list it in, as atmo reads them.
		const space = parseSpaceUri(uri.replace(/^at:\/\/([^/]+)\/space\//, 'at:space/$1/'));
		if (space?.type === CALENDAR && space.key === 'self' && (await isWalkGroup(space.authority))) groupDids.add(space.authority);
	}
	let deleted = 0;
	const left = [];
	for (const did of groupDids) {
		const space = calendarOf({ did });
		const listed = await repo.list(space, RSVP, { max: 1000 }).catch((e) => {
			left.push(`${did}: unlisted (${String(e).slice(0, 200)})`);
			return { records: [] };
		});
		for (const r of listed.records) {
			await repo.delete(space, RSVP, keyOf(r.uri)).then(
				() => deleted++,
				(e) => left.push(`${r.uri}: ${String(e).slice(0, 200)}`)
			);
		}
		if (listed.cutOff) left.push(`${did}: more than 1000 answers`);
	}
	// Public RSVPs in their own repo, to an event of a walk group.
	let cursor;
	for (let i = 0; i < 10; i++) {
		const q = new URLSearchParams({ repo: who.did, collection: RSVP, limit: '100', ...(cursor ? { cursor } : {}) });
		const page = await getJson(`${PDS}/xrpc/com.atproto.repo.listRecords?${q}`);
		if (page.status !== 200) left.push(`${who.name}'s public RSVPs unlisted: ${page.status} ${page.text.slice(0, 200)}`);
		const records = page.status === 200 && Array.isArray(page.body.records) ? page.body.records : [];
		for (const r of records) {
			const authority = /^at:\/\/([^/]+)\//.exec(r.value?.subject?.uri ?? '')?.[1];
			if (!authority || !(groupDids.has(authority) || (await isWalkGroup(authority)))) continue;
			const gone = await getJson(`${PDS}/xrpc/com.atproto.repo.deleteRecord`, {
				method: 'POST',
				headers: { 'content-type': 'application/json', authorization: `Bearer ${jwt}` },
				body: JSON.stringify({ repo: who.did, collection: RSVP, rkey: keyOf(r.uri) })
			});
			if (gone.status === 200) deleted++;
			else left.push(`${r.uri}: ${gone.status} ${gone.text.slice(0, 200)}`);
		}
		cursor = page.body?.cursor;
		if (!cursor || !records.length) break;
	}
	return { deleted, left, groups: groupDids.size };
}
let clearedThisRun = false;
async function clearEarlierAnswersStep() {
	if (clearedThisRun) return note('cleared already in this run');
	for (const who of [ALICE, BOB]) {
		const { deleted, left, groups } = await clearEarlierAnswers(who);
		check(`${who.name}'s answers from earlier runs are gone`, left.length === 0, `${deleted} deleted, across ${groups} walk groups; ${left.length} not:\n${left.join('\n')}`);
	}
	clearedThisRun = true;
}

step('members', 'clear-earlier-answers', () => clearEarlierAnswersStep());

step('members', 'a-member-and-an-outsider', async () => {
	const bob = await personFor(BOB);
	if (!(await bob.isMember(S.g2.did).catch(() => false))) {
		const r = await bob.requestJoin(S.g2.did).catch((e) => ({ error: String(e) }));
		note(`bob joins ${S.g2.handle} by script: ${JSON.stringify(r).slice(0, 200)}`);
	}
	check('bob is a member of the open group', (await bob.isMember(S.g2.did).catch((e) => `error ${e}`)) === true);
	check('carol is not', (await (await personFor(CAROL)).isMember(S.g2.did).catch((e) => `error ${e}`)) === false);
});

step('members', 'alice-turns-members-only-events-on', async () => {
	const page = await signInToAtmo(ALICE);
	await goto(page, groupUrl(S.g2));
	await allowIfAsked(page, ALICE, groupUrl(S.g2));
	const approve = page.getByRole('button', { name: /^approve posting$/i });
	if (await approve.isVisible().catch(() => false)) {
		note('she approves posting first');
		await approve.click();
		await page.waitForURL((u) => u.origin !== ATMO, { timeout: 30_000 });
		logSeen(await through(page, ALICE, (u) => u.origin === ATMO));
		await settle(page);
		await goto(page, groupUrl(S.g2));
	}
	await page.getByRole('button', { name: /^posting tools$/i }).click();
	const tools = page.getByRole('dialog', { name: /^posting tools for /i });
	await tools.waitFor({ timeout: 10_000 });
	note(`posting tools say: ${await text(page, '[role=dialog]')}`);
	await shot(page, 'mo-posting-tools-before');
	const turnOn = tools.getByRole('button', { name: /^turn on members-only events$|^approve at the group host$/i });
	check('posting tools offer "Turn on members-only events"', await turnOn.isVisible().catch(() => false));
	await turnOn.click();
	await page.waitForURL((u) => u.origin !== ATMO, { timeout: 60_000 });
	logSeen(await through(page, ALICE, (u) => u.origin === ATMO));
	await settle(page);
	await hydrated(page);
	await saveBrowser('alice');
	note(`she comes back to ${page.url().split('?')[0]}${new URL(page.url()).search}`);
	await goto(page, groupUrl(S.g2));
	await page.getByRole('button', { name: /^posting tools$/i }).click();
	await page.getByRole('dialog', { name: /^posting tools for /i }).waitFor({ timeout: 10_000 });
	const now = await text(page, '[role=dialog]');
	await shot(page, 'mo-posting-tools-after');
	check('posting tools now say members-only events are on', /on\. choose "members only"/i.test(now), now);
	await page.keyboard.press('Escape');
});

step('members', 'the-calendar-policy', async () => {
	// As the group publishes it in the space, read as a member (what atmo itself checks).
	const got = await (await personFor(ALICE))
		.reader({ did: S.g2.did, origin: HOST })
		.get({ space: calendarOf(S.g2), repo: S.g2.did, collection: 'com.atproto.space.policy', rkey: 'self' })
		.catch((e) => ({ error: String(e) }));
	const policy = got?.value ? G.parsePublishedPolicy(got.value) : got;
	log(`       the calendar's published policy: ${JSON.stringify(got?.value ?? got)}`);
	const grant = (role) => policy?.grants?.find((g) => g.role === role);
	check('the calendar `self` is there, for members alone', policy?.publicRead === false, JSON.stringify(policy));
	check('members read and write there', grant('member')?.read === true && grant('member')?.write === true);
	check('admins read, write, and post events as the group', grant('admin')?.read && grant('admin')?.write && grant('admin')?.permissions?.includes(EVENT_WRITE), JSON.stringify(grant('admin')));
});

step('members', 'alice-posts-a-members-only-event', async () => {
	const page = await signInToAtmo(ALICE);
	await goto(page, `${groupUrl(S.g2)}/events/new`);
	S.moName = `Members supper ${RUN} ${Date.now().toString(36).slice(-3)}`;
	await typeEvent(page, S.moName);
	const members = choice(page, /^members only$/i);
	check('the editor offers "Members only"', await members.isVisible().catch(() => false));
	await members.click();
	await sleep(300);
	await shot(page, 'mo-new-members-only');
	await describe(page, 'new members-only event');
	await page.getByRole('button', { name: /^publish/i }).click();
	const records = await until(
		() => calendarRecords(ALICE, S.g2, EVENTS).catch((e) => ({ error: String(e) })),
		(r) => Array.isArray(r) && r.some((x) => x.value?.name === S.moName),
		30
	);
	const made = Array.isArray(records) ? records.find((x) => x.value?.name === S.moName) : null;
	check("the event is in the group's calendar, written by the group", made?.repo === S.g2.did, made ? `${made.uri}` : JSON.stringify(records));
	if (made) {
		S.moRkey = made.rkey ?? keyOf(made.uri);
		S.moUri = made.uri;
		S.moCid = made.cid;
		keep();
	}
	const pub = await groupRecords(S.g2.did, EVENTS);
	check("and not in the group's public repo", Array.isArray(pub) && !pub.some((x) => x.value?.name === S.moName), Array.isArray(pub) ? `${pub.length} public` : JSON.stringify(pub));
	await settle(page);
	note(`after Publish she is at ${page.url().split('?')[0]}`);
	await goto(page, groupUrl(S.g2));
	const says = await text(page, 'main');
	await shot(page, 'mo-group-page-alice');
	const item = page.getByTestId('members-only-event').filter({ hasText: S.moName });
	check('the group page lists it for her, marked "Members only"', (await item.isVisible().catch(() => false)) && /members only/i.test(await item.innerText().catch(() => '')), says);
});

step('members', 'bob-rsvps-and-changes-his-answer', async () => {
	const url = moEventUrl(S.g2, S.moRkey);
	const page = await signInToAtmo(BOB);
	await goto(page, groupUrl(S.g2));
	await allowIfAsked(page, BOB, groupUrl(S.g2));
	const listed = page.getByTestId('members-only-event').filter({ hasText: S.moName });
	check("bob sees it on the group's page", await listed.isVisible().catch(() => false), (await text(page, 'main')));
	await goto(page, url);
	await allowIfAsked(page, BOB, url);
	await describe(page, 'bob at the event');
	await shot(page, 'mo-event-bob');
	check('the event page shows it to him, marked members only', (await text(page, 'main')).includes(S.moName) && /members only\. only members of/i.test(await text(page, 'main')));
	await page.getByRole('button', { name: 'Going', exact: true }).click();
	await page.getByText(/you're going/i).first().waitFor({ timeout: 30_000 }).catch(() => {});
	let mine = await ownAnswers(BOB, S.g2, S.moRkey);
	check('his answer is in his own repo in the calendar, under the event\'s key, going', mine.length === 1 && keyOf(mine[0].uri) === S.moRkey && mine[0].value.status === `${RSVP}#going`, JSON.stringify(mine.map((r) => [keyOf(r.uri), r.value.status])));
	check('and points at the event as he saw it', mine[0]?.value?.subject?.cid === S.moCid, mine[0]?.value?.subject?.cid);
	await page.getByRole('button', { name: /^remove$/i }).click();
	await page.getByRole('button', { name: 'Interested', exact: true }).waitFor({ timeout: 30_000 });
	await page.getByRole('button', { name: 'Interested', exact: true }).click();
	await page.getByText(/you're interested/i).first().waitFor({ timeout: 30_000 }).catch(() => {});
	mine = await ownAnswers(BOB, S.g2, S.moRkey);
	check('after Remove and Interested: still one answer, same key, interested', mine.length === 1 && keyOf(mine[0].uri) === S.moRkey && mine[0].value.status === `${RSVP}#interested`, JSON.stringify(mine.map((r) => [keyOf(r.uri), r.value.status])));
	await goto(page, url);
	const says = await text(page, 'main');
	await shot(page, 'mo-event-bob-interested');
	check('after a reload the page says "You\'re Interested"', /you're interested/i.test(says), says);
	check('and counts him among the interested', /1 interested/i.test(says), says);
	const who = page.getByRole('button', { name: /interested/i }).filter({ hasText: /\d/ }).first();
	if (await who.isVisible().catch(() => false)) {
		await who.click();
		await sleep(600);
		const list = await text(page);
		await shot(page, 'mo-attendees-bob');
		check('the attendee list names him', list.includes(BOB.handle) || /bob/i.test(list), list);
		await page.keyboard.press('Escape');
	} else check('the attendee count opens a list', false);
});

step('members', 'an-answer-written-as-atmo-garden-writes-one', async () => {
	const url = moEventUrl(S.g2, S.moRkey);
	const space = calendarOf(S.g2);
	const repo = await ownSpaces(ALICE);
	for (const r of await ownAnswers(ALICE, S.g2, S.moRkey)) await repo.delete(space, RSVP, keyOf(r.uri));
	const writeGarden = async (status) => {
		const key = tid();
		await repo.put(space, RSVP, key, {
			$type: RSVP,
			status: `${RSVP}#${status}`,
			subject: { uri: spaceRecordUri(space, S.g2.did, EVENTS, S.moRkey), cid: S.moCid },
			createdAt: new Date().toISOString()
		});
		return key;
	};
	// Shown as hers.
	const first = await writeGarden('going');
	note(`atmo.garden-style answer for alice under ${first}`);
	const page = await signInToAtmo(ALICE);
	await goto(page, url);
	await allowIfAsked(page, ALICE, url);
	let says = await text(page, 'main');
	await shot(page, 'mo-event-alice-garden-answer');
	check('atmo shows the atmo.garden answer as hers ("You\'re Going")', /you're going/i.test(says), says);
	check('and counts it with bob\'s: 1 going, 1 interested', /1 going/i.test(says) && /1 interested/i.test(says), says);
	// Removed from atmo: the atmo.garden answer goes.
	await page.getByRole('button', { name: /^remove$/i }).click();
	await page.getByRole('button', { name: 'Going', exact: true }).waitFor({ timeout: 30_000 });
	let mine = await ownAnswers(ALICE, S.g2, S.moRkey);
	check('Remove deletes it from her repo', mine.length === 0, JSON.stringify(mine.map((r) => keyOf(r.uri))));
	// Answered from a page loaded before an atmo.garden answer arrived: that answer is updated in place.
	await goto(page, url);
	await page.getByRole('button', { name: 'Interested', exact: true }).isEnabled({ timeout: 15_000 }).catch(() => false);
	await sleep(1500);
	const second = await writeGarden('going');
	note(`a second atmo.garden-style answer under ${second}, after her page loaded`);
	await page.getByRole('button', { name: 'Interested', exact: true }).click();
	await page.getByText(/you're interested/i).first().waitFor({ timeout: 30_000 }).catch(() => {});
	mine = await ownAnswers(ALICE, S.g2, S.moRkey);
	check('her answer from atmo updates that record, under its own key', mine.length === 1 && keyOf(mine[0].uri) === second && mine[0].value.status === `${RSVP}#interested`, JSON.stringify(mine.map((r) => [keyOf(r.uri), r.value.status])));
	await goto(page, url);
	says = await text(page, 'main');
	check('after a reload: "You\'re Interested", 2 interested', /you're interested/i.test(says) && /2 interested/i.test(says), says);
	await page.getByRole('button', { name: /^remove$/i }).click();
	await page.getByRole('button', { name: 'Going', exact: true }).waitFor({ timeout: 30_000 }).catch(() => {});
	mine = await ownAnswers(ALICE, S.g2, S.moRkey);
	check('cancel removes it', mine.length === 0, JSON.stringify(mine.map((r) => keyOf(r.uri))));
});

step('members', 'your-events-lists-it', async () => {
	const page = await signInToAtmo(BOB);
	let ok = false;
	let says = '';
	for (let i = 0; i < 3 && !ok; i++) {
		await goto(page, ATMO);
		const item = page.getByTestId('your-members-only-event').filter({ hasText: S.moName });
		ok = await item.isVisible().catch(() => false);
		says = await text(page, 'main');
		if (!ok) await sleep(2000);
	}
	await shot(page, 'mo-your-events-bob');
	// What the section held, so a miss shows whether it was full of other events.
	const cards = await page.getByTestId('your-members-only-event').allInnerTexts().catch(() => []);
	check('bob\'s Your events lists the members-only event he answered', ok, `${cards.length} members-only card(s): ${cards.map((c) => c.replace(/\s+/g, ' ')).join(' | ')}\n\n${says}`);
});

step('members', 'outsiders-see-nothing', async () => {
	const url = moEventUrl(S.g2, S.moRkey);
	const carol = await signInToAtmo(CAROL);
	await goto(carol, groupUrl(S.g2));
	let says = await text(carol, 'main');
	check("carol (signed in, not a member) sees no members-only event on the group's page", !says.includes(S.moName) && !(await carol.getByTestId('members-only-event').count()), says);
	const status = await goto(carol, url);
	says = await text(carol, 'main');
	await shot(carol, 'mo-event-carol');
	await describe(carol, 'carol at the event');
	check('the event page gives her no event and no attendees', !says.includes(S.moName) && !/\d+ (going|interested)/i.test(says), `${status} ${says}`);
	note(`it answered ${status}`);
	const visitor = await pageFor('visitor');
	const vStatus = await goto(visitor, url);
	says = await text(visitor, 'main');
	await shot(visitor, 'mo-event-visitor');
	check('signed out: no event, no attendees, a sign-in offer', !says.includes(S.moName) && !/\d+ (going|interested)/i.test(says) && /sign in/i.test(says), `${vStatus} ${says}`);
	await goto(visitor, groupUrl(S.g2));
	check("signed out, the group's page does not list it", !(await text(visitor, 'main')).includes(S.moName));
	await runCron();
	await goto(visitor, `${ATMO}/search?${new URLSearchParams({ q: S.moName })}`);
	says = await text(visitor, 'main');
	check('search does not find it', /no events found/i.test(says) && !(await visitor.locator(`main a:has-text("${S.moName}")`).count()), says);
	const pub = await groupRecords(S.g2.did, EVENTS);
	check("the group's public repo does not hold it", Array.isArray(pub) && !pub.some((x) => x.value?.name === S.moName));
	const answers = await getJson(`${PDS}/xrpc/com.atproto.repo.listRecords?${new URLSearchParams({ repo: BOB.did, collection: RSVP, limit: '100' })}`).then((r) => (r.status === 200 ? r.body.records : r));
	check("bob's public repo holds no answer to it", Array.isArray(answers) ? !answers.some((x) => JSON.stringify(x.value).includes(S.moRkey)) : true, Array.isArray(answers) ? `${answers.length} public RSVPs` : JSON.stringify(answers));
});

step('members', 'public-posting-still-works', async () => {
	const page = await signInToAtmo(ALICE);
	await goto(page, `${groupUrl(S.g2)}/events/new`);
	S.pubName = `Open picnic ${RUN} ${Date.now().toString(36).slice(-3)}`;
	await typeEvent(page, S.pubName);
	const pubChoice = choice(page, /^public$/i);
	if (await pubChoice.isVisible().catch(() => false)) await pubChoice.click();
	await shot(page, 'mo-new-public');
	await page.getByRole('button', { name: /^publish/i }).click();
	const records = await until(
		() => groupRecords(S.g2.did, EVENTS),
		(r) => Array.isArray(r) && r.some((x) => x.value?.name === S.pubName),
		30
	);
	check("a public event still goes to the group's public repo", Array.isArray(records) && records.some((x) => x.value?.name === S.pubName), Array.isArray(records) ? `${records.length} public` : JSON.stringify(records));
	const cal = await calendarRecords(ALICE, S.g2, EVENTS).catch(() => []);
	check('and not into the calendar', !cal.some((x) => x.value?.name === S.pubName));
	keep();
});

// ---------- the run's index: one page to review it by ----------
const esc = (v) =>
	String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const href = (name) => name.split('/').map(encodeURIComponent).join('/');
const clock = (ms) => {
	const t = Math.max(0, Math.floor(ms / 1000));
	return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}`;
};
/** Writes index.html and results.json into the run's folder. Safe to call more than once. */
function writeIndex() {
	const failed = results.filter((r) => !r.ok);
	const app = `${process.env.WALK_APP_BRANCH ?? '?'} @ ${process.env.WALK_APP_REV ?? '?'}`;
	fs.writeFileSync(
		path.join(RUN_DIR, 'results.json'),
		mask(JSON.stringify(
			{
				started: STARTED.toISOString(),
				app,
				run: RUN,
				only: ONLY,
				fresh: FRESH,
				steps: ran.map((r) => ({ ...r, browsers: [...r.browsers] })),
				checks: results,
				proxyReloads,
				proxySeen,
				videos: videos.map(({ page, ...v }) => v)
			},
			null,
			'\t'
		))
	);
	const now = Date.now();
	/** How long a step ran, or has run so far. */
	const took = (r) => (r.skipped ? 0 : r.ms || now - r.started);
	const videoLinks = (r) =>
		videos
			.filter((v) => v.kept && r.browsers.has(v.key) && v.opened <= r.started + took(r) && (v.closed ?? Infinity) >= r.started)
			.map((v) => {
				const at = Math.max(0, r.started - v.opened);
				return `<a href="video/${href(v.file)}#t=${Math.floor(at / 1000)}">${esc(v.key)} at ${clock(at)}</a>`;
			})
			.join(' · ');
	const checkItem = (c) => {
		const short = c.detail.length > 400 ? `${c.detail.slice(0, 400)} …` : c.detail;
		const more = c.text ? ` <a href="${href(c.text)}">whole text</a>` : '';
		const pic = c.shot ? ` <a href="${href(c.shot)}">picture</a>` : '';
		return `<li class="${c.ok ? 'ok' : 'fail'}"><span class="mark">${c.ok ? 'ok' : 'FAIL'}</span> ${esc(c.label)}${more}${pic}${
			short ? `<details><summary>text</summary><pre>${esc(short)}</pre></details>` : ''
		}</li>`;
	};
	const stepBlock = (r, i) => {
		const checks = results.filter((c) => c.step === r.name);
		const bad = checks.filter((c) => !c.ok).length;
		const state = r.skipped ? 'skipped' : bad ? 'fail' : 'pass';
		const reloads = proxyReloads.filter((p) => p.step === r.name);
		const pics = [...r.shots, ...checks.filter((c) => c.shot).map((c) => c.shot)];
		return `<section class="step ${state}" id="s${i + 1}">
<h2><span class="badge">${state === 'pass' ? 'pass' : state === 'fail' ? 'FAIL' : 'skipped'}</span> ${i + 1}. ${esc(r.name)} <small>${(r.ms / 1000).toFixed(1)}s</small></h2>
${videoLinks(r) ? `<p class="video">video: ${videoLinks(r)}</p>` : ''}
${checks.length ? `<ul class="checks">${checks.map(checkItem).join('\n')}</ul>` : ''}
${reloads.length ? `<p class="proxy">reloaded for the proxy: ${reloads.map((p) => `${esc(p.url)} (${esc(p.outcome)}: ${esc(p.why)})`).join('; ')}</p>` : ''}
${pics.length ? `<div class="pics">${pics.map((n) => `<a href="${href(n)}"><img loading="lazy" src="${href(n)}" alt="${esc(n)}"><span>${esc(n)}</span></a>`).join('')}</div>` : ''}
</section>`;
	};
	const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Groups walk ${esc(STARTED.toISOString().slice(0, 16).replace('T', ' '))}</title>
<style>
:root { --bg: #fbfbfa; --fg: #1c1c1a; --muted: #6b6b66; --line: #e2e2de; --ok: #1f7a3a; --fail: #b3261e; --skip: #8a6d00; --card: #fff; }
@media (prefers-color-scheme: dark) { :root { --bg: #161615; --fg: #ececea; --muted: #a3a39d; --line: #34342f; --ok: #6fcf8b; --fail: #ff8a80; --skip: #e0c050; --card: #1f1f1d; } }
body { background: var(--bg); color: var(--fg); font: 15px/1.5 system-ui, sans-serif; margin: 0 auto; max-width: 1100px; padding: 16px; }
h1 { font-size: 1.4rem; margin: 0 0 4px; } h2 { font-size: 1.05rem; margin: 0 0 6px; } small, .meta { color: var(--muted); }
a { color: inherit; } .step { background: var(--card); border: 1px solid var(--line); border-left: 4px solid var(--ok); border-radius: 6px; padding: 12px; margin: 12px 0; }
.step.fail { border-left-color: var(--fail); } .step.skipped { border-left-color: var(--skip); }
.badge { font-size: .75rem; font-weight: 600; padding: 1px 6px; border-radius: 4px; border: 1px solid currentColor; }
.pass .badge { color: var(--ok); } .fail .badge { color: var(--fail); } .skipped .badge { color: var(--skip); }
.checks { list-style: none; padding: 0; margin: 6px 0; } .checks li { margin: 2px 0; } .mark { font-weight: 600; display: inline-block; min-width: 3em; }
li.ok .mark { color: var(--ok); } li.fail .mark { color: var(--fail); }
details { margin-left: 3em; } pre { white-space: pre-wrap; word-break: break-word; font-size: .8rem; color: var(--muted); }
.pics { display: grid; grid-template-columns: repeat(auto-fill, minmax(200px, 1fr)); gap: 8px; margin-top: 8px; }
.pics a { text-decoration: none; font-size: .75rem; color: var(--muted); } .pics img { width: 100%; height: 150px; object-fit: cover; object-position: top; border: 1px solid var(--line); border-radius: 4px; display: block; }
.proxy, .video { font-size: .85rem; } .summary li { margin: 2px 0; }
</style></head><body>
<h1>Groups walk, ${esc(STARTED.toLocaleString())}</h1>
<p class="meta">${esc(app)} · groups of run ${esc(RUN)}${FRESH ? ' (fresh)' : ''} · sections: ${esc(ONLY.length ? ONLY.join(', ') : 'all')}<br>
${results.length - failed.length} of ${results.length} checks passed · ${ran.length} steps · ${proxyReloads.length} reload(s) for the proxy ·
<a href="walk.log">log</a> · <a href="results.json">results.json</a></p>
${failed.length ? `<h2>Failed</h2><ul class="summary">${failed.map((f) => `<li><a href="#s${ran.findIndex((r) => r.name === f.step) + 1}">${esc(f.step)}</a>: ${esc(f.label)}</li>`).join('')}</ul>` : ''}
${videos.length ? `<p class="video">videos: ${videos.map((v) => (v.kept ? `<a href="video/${href(v.file)}">${esc(v.file)}</a>` : `${esc(v.file)} (${v.page ? 'still recording' : 'not kept'})`)).join(' · ')}</p>` : '<p class="video">no video</p>'}
${ran.map(stepBlock).join('\n')}
</body></html>
`;
	fs.writeFileSync(path.join(RUN_DIR, 'index.html'), mask(html));
}

// ---------- run ----------
let stopping = false;
for (const signal of ['SIGINT', 'SIGTERM'])
	process.once(signal, async () => {
		if (stopping) return;
		stopping = true;
		log(`\nstopped by ${signal}: closing the browsers and writing the index`);
		for (const key of Object.keys(pages)) await closePage(key).catch(() => {});
		await browser.close().catch(() => {});
		writeIndex();
		process.exit(130);
	});
let failedSetup = false;
try {
	for (const s of steps) {
		const wanted = !ONLY.length || ONLY.includes(s.section) || ONLY.includes(s.name) || s.section === 'setup';
		if (!wanted) continue;
		CURRENT = `${s.section}/${s.name}`;
		log(`\n${CURRENT}`);
		const started = Date.now();
		ran.push({ name: CURRENT, started, ms: 0, skipped: failedSetup, shots: [], browsers: new Set() });
		if (failedSetup) {
			log('  skipped: setup failed');
			continue;
		}
		appErrors = [];
		try {
			await s.fn();
		} catch (e) {
			// The whole message: Playwright's call log after its first line says what it waited for.
			check(`the step ran to its end`, false, e.message);
			if (s.section === 'setup') failedSetup = true;
		}
		await Promise.all([...classifying]);
		if (appErrors.length)
			check(
				'atmo answered no 5xx of its own for a page or a remote call',
				false,
				appErrors.map((a) => `[${a.page}] ${a.what}\n${a.body}`).join('\n\n')
			);
		const failedHere = results.some((r) => r.step === CURRENT && !r.ok);
		const proxyHere = proxySeen.filter((p) => p.step === CURRENT);
		if (failedHere && proxyHere.length)
			note(`the proxy spoiled ${proxyHere.length} request(s) in this step; a failure here may be the proxy's: ${proxyHere.map((p) => `[${p.page}] ${p.what}`).join('; ')}`);
		await failuresSaved();
		ranNow().ms = Date.now() - started;
		log(`  (${(ranNow().ms / 1000).toFixed(1)}s)`);
		// Kept as it goes, so a run cut short still has its page.
		writeIndex();
	}
} finally {
	keep();
	// Closing each browser is what finishes its video.
	for (const key of Object.keys(pages)) await closePage(key);
	await browser.close().catch(() => {});
	writeIndex();
}
const failed = results.filter((r) => !r.ok);
log(`\n${results.length - failed.length} of ${results.length} checks passed`);
for (const f of failed) log(`  FAIL ${f.step}: ${f.label}`);
log(`log: ${LOG}`);
log(`review: ${path.join(RUN_DIR, 'index.html')}`);
process.exit(failed.length ? 1 : 0);
