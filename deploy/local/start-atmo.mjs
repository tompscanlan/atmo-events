// Serves the built atmo on the local test network as its app "atmo" (port 5454), the way the
// snowglobe image does on a globe (deploy/snowglobe/run.sh): wrangler's local runtime, with D1, KV
// and R2 kept under deploy/local/.data/state, and the timer fired every minute (cron.mjs's job).
// Build first: pnpm --filter web build.
//
//   node deploy/local/start-atmo.mjs <snowglobe checkout>
//
// Its secrets (COOKIE_SECRET, CLIENT_ASSERTION_KEY, CRON_SECRET) are made once, for this machine
// only, in deploy/local/.data/secrets.env. Stop it with Ctrl-C.
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const WEB = path.join(ROOT, 'apps', 'web');
const SG = path.resolve(process.argv[2] ?? process.env.SNOWGLOBE_DIR ?? '');
const SNOWGLOBE = path.join(SG, 'bin', 'snowglobe.mjs');
if (!fs.existsSync(SNOWGLOBE))
	throw new Error('Give the snowglobe checkout: node deploy/local/start-atmo.mjs <folder>');
if (!fs.existsSync(path.join(WEB, '.svelte-kit', 'worker.js')))
	throw new Error('No built Worker: run pnpm --filter web build first.');
const FILE = path.join(HERE, 'snowglobe.yml');
const GLOBE = /^globe:\s*(\S+)/m.exec(fs.readFileSync(FILE, 'utf8'))[1];
const ATMO_HOST = `atmo.app.${GLOBE}.local.snowglobe.at`;
const PORT = 5454;

const DATA = path.join(HERE, '.data');
fs.mkdirSync(path.join(DATA, 'state'), { recursive: true });
const SECRETS = path.join(DATA, 'secrets.env');
if (!fs.existsSync(SECRETS)) {
	const require = createRequire(path.join(WEB, 'package.json'));
	const { generateClientAssertionKey } = require('@atcute/oauth-node-client');
	const key = await generateClientAssertionKey('main-key');
	fs.writeFileSync(
		SECRETS,
		[
			`COOKIE_SECRET=${randomBytes(32).toString('base64url')}`,
			`CLIENT_ASSERTION_KEY='${JSON.stringify(key)}'`,
			'CRON_SECRET=local-network-only',
			''
		].join('\n'),
		{ mode: 0o600 }
	);
}

// The image's config, with its two paths made absolute so it can live here.
const config = fs
	.readFileSync(path.join(ROOT, 'deploy', 'snowglobe', 'wrangler.jsonc'), 'utf8')
	.replace('".svelte-kit/worker.js"', JSON.stringify(path.join(WEB, '.svelte-kit', 'worker.js')))
	.replace('".svelte-kit/cloudflare"', JSON.stringify(path.join(WEB, '.svelte-kit', 'cloudflare')));
const CONFIG = path.join(DATA, 'wrangler.jsonc');
fs.writeFileSync(CONFIG, config);

const WRANGLER = path.join(WEB, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
const env = {
	...process.env,
	SG_FILE: FILE,
	WRANGLER_SEND_METRICS: 'false',
	CLOUDFLARE_CF_FETCH_ENABLED: 'false'
};
const persist = ['--persist-to', path.join(DATA, 'state')];
// The og image's tables, as run.sh applies them at each start.
const og = spawnSync(
	process.execPath,
	[WRANGLER, 'd1', 'execute', 'atmo', '--local', '--config', CONFIG, ...persist, '--file', path.join(WEB, 'scripts', 'og-cache-schema.sql')],
	{ cwd: WEB, env, stdio: ['ignore', 'ignore', 'inherit'] }
);
if (og.status !== 0) process.exit(og.status ?? 1);

const server = spawn(
	process.execPath,
	[
		SNOWGLOBE, 'run', '--app', 'atmo', '--',
		process.execPath, WRANGLER, 'dev',
		'--config', CONFIG,
		'--ip', '0.0.0.0', '--port', String(PORT),
		...persist,
		'--test-scheduled',
		'--local-upstream', ATMO_HOST, '--upstream-protocol', 'https',
		'--show-interactive-dev-session=false',
		'--env-file', SECRETS
	],
	{ cwd: WEB, env, stdio: 'inherit' }
);
// wrangler's local runtime does not fire the timer itself.
const tick = setInterval(() => {
	fetch(`http://127.0.0.1:${PORT}/__scheduled?cron=*+*+*+*+*`, { signal: AbortSignal.timeout(50_000) }).catch(
		() => {}
	);
}, 60_000);
server.on('exit', (code) => {
	clearInterval(tick);
	process.exit(code ?? 0);
});
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => server.kill(signal));
console.log(`atmo: https://${ATMO_HOST} (port ${PORT} here)`);
