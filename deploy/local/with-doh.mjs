// Test networks only. Lets the network's group hosts read another app's permission set without the
// public DNS: starts `doh` (doh.mjs, in the group host's own image, which has node) on the network,
// answering `_lexicon.calendar.lexicon.community` with the network's lexicon authority, and recreates
// both group hosts with DNS_OVER_HTTPS pointing at it. Their data is kept. Run it after each
// `snowglobe up`, which renders the hosts without it; `snowglobe down` removes `doh` too.
//
//   node deploy/local/with-doh.mjs <snowglobe checkout>
//
// The snowglobe checkout is the one `up` ran from (its compose file names its folders).
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SG = path.resolve(process.argv[2] ?? process.env.SNOWGLOBE_DIR ?? '');
if (!fs.existsSync(path.join(SG, 'bin', 'snowglobe.mjs')))
	throw new Error('Give the snowglobe checkout: node deploy/local/with-doh.mjs <folder>');
const GLOBE = /^globe:\s*(\S+)/m.exec(fs.readFileSync(path.join(HERE, 'snowglobe.yml'), 'utf8'))[1];

function dataDir() {
	const xdg = process.env.XDG_DATA_HOME;
	if (xdg && path.isAbsolute(xdg)) return path.join(xdg, 'snowglobe');
	if (process.platform === 'win32')
		return path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'snowglobe');
	return path.join(os.homedir(), '.local', 'share', 'snowglobe');
}
const STATE = path.join(dataDir(), GLOBE);
const COMPOSE = path.join(STATE, 'globe', 'compose.yml');
const readEnv = (file) =>
	Object.fromEntries(
		fs
			.readFileSync(file, 'utf8')
			.split(/\r?\n/)
			.filter((l) => /^[A-Z_][A-Z0-9_]*=/.test(l))
			.map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1).replace(/^['"]|['"]$/g, '')])
	);
const authority = readEnv(path.join(STATE, 'accounts.env')).LEX_AUTHORITY_DID;
if (!authority) throw new Error(`no LEX_AUTHORITY_DID in ${path.join(STATE, 'accounts.env')}: is the network up?`);
const image = /image:\s*(snowglobe-group-host:\S+)/.exec(fs.readFileSync(COMPOSE, 'utf8'))?.[1];
if (!image) throw new Error(`no group host image in ${COMPOSE}`);
const hosts = [...fs.readFileSync(COMPOSE, 'utf8').matchAll(/^  (grouphost-[a-z0-9]+):\s*$/gm)]
	.map((m) => m[1])
	.filter((s) => !/-(dns|console)$/.test(s));

const records = `_lexicon.calendar.lexicon.community=${authority}`;
const doh = path.join(HERE, 'doh.mjs').replace(/\\/g, '/');
const override = [
	'services:',
	'  doh:',
	`    image: ${image}`,
	'    restart: unless-stopped',
	'    entrypoint: ["node", "/doh/doh.mjs"]',
	'    environment:',
	`      DOH_RECORDS: "${records}"`,
	'      PORT: "8053"',
	'    volumes:',
	`      - "${doh}:/doh/doh.mjs:ro"`,
	'    networks: [snowglobe]',
	...hosts.flatMap((h) => [`  ${h}:`, '    environment:', '      DNS_OVER_HTTPS: http://doh:8053/dns-query'])
].join('\n');
const dir = path.join(HERE, '.data');
fs.mkdirSync(dir, { recursive: true });
const file = path.join(dir, 'doh-override.yml');
fs.writeFileSync(file, `${override}\n`);

// compose reads the whole file, so it needs the snowglobe's secrets and bind address.
const env = {
	...process.env,
	...readEnv(path.join(STATE, 'secrets.env')),
	SG_BIND: fs.readFileSync(path.join(STATE, 'bind'), 'utf8').trim(),
	SG_LEXICON_AUTHORITY_DID: authority
};
const r = spawnSync(
	'docker',
	['compose', '-p', GLOBE, '--project-directory', SG, '-f', COMPOSE, '-f', file, 'up', '-d', '--no-deps', '--no-build', 'doh', ...hosts],
	{ env, stdio: 'inherit' }
);
if (r.status !== 0) process.exit(r.status ?? 1);
console.log(`doh answers ${records}; ${hosts.join(' ')} ask it`);
