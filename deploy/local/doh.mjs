// A DNS-over-HTTPS responder for a local test network, test-only: it answers, in the JSON form
// Cloudflare's resolver gives (application/dns-json), the `_lexicon` TXT records listed in
// DOH_RECORDS, and nothing else (NXDOMAIN). A group host pointed at it (DNS_OVER_HTTPS) finds
// another app's permission set inside the network, never on the public DNS.
//   DOH_RECORDS  comma-separated `name=did` pairs, e.g.
//                `_lexicon.calendar.lexicon.community=did:plc:abc`
//   PORT         where it listens (default 8053), on every interface
import http from 'node:http';

const records = new Map(
	(process.env.DOH_RECORDS ?? '')
		.split(',')
		.map((pair) => pair.trim())
		.filter(Boolean)
		.map((pair) => {
			const at = pair.indexOf('=');
			return [pair.slice(0, at).toLowerCase().replace(/\.$/, ''), pair.slice(at + 1)];
		})
);
const TXT = 16;

http
	.createServer((req, res) => {
		const url = new URL(req.url ?? '/', 'http://doh');
		const name = (url.searchParams.get('name') ?? '').toLowerCase().replace(/\.$/, '');
		const type = (url.searchParams.get('type') ?? '').toUpperCase();
		const did = records.get(name);
		const found = url.pathname === '/dns-query' && (type === 'TXT' || type === String(TXT)) && did;
		const answer = found
			? {
					Status: 0,
					Question: [{ name, type: TXT }],
					Answer: [{ name, type: TXT, TTL: 60, data: `"did=${did}"` }]
				}
			: { Status: 3, Question: [{ name, type: TXT }] };
		console.log(`${new Date().toISOString()} ${name} ${type} -> ${found ? did : 'NXDOMAIN'}`);
		res.writeHead(200, { 'content-type': 'application/dns-json' });
		res.end(JSON.stringify(answer));
	})
	.listen(Number(process.env.PORT ?? 8053), '0.0.0.0');
