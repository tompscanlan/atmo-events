// Addresses in a space, as the permissioned data proposal writes them. Values only, so pages can
// import them.
import { isDid, isNsid, isRecordKey } from '@atcute/lexicons/syntax';

/** A space's URI, `at:space/<authority>/<type>/<skey>`: the only form this app writes. */
export function spaceUri(authority: string, type: string, key: string): string {
	return `at:space/${authority}/${type}/${key}`;
}

/** A space record's URI, in the form `getRecord` returns. */
export function spaceRecordUri(
	space: string,
	repo: string,
	collection: string,
	rkey: string
): string {
	return `${space}/${repo}/${collection}/${rkey}`;
}

/** The authority, type and key of a space URI, `at:space/<did>/<type>/<skey>`; null for anything
 *  else, or for one whose authority is not a DID, whose type is not an NSID or whose key is not a
 *  record key. */
export function parseSpaceUri(
	uri: string
): { authority: string; type: string; key: string } | null {
	const match = /^at:space\/([^/]+)\/([^/]+)\/([^/]+)$/.exec(uri);
	if (!match) return null;
	const [, authority, type, key] = match;
	return isDid(authority) && isNsid(type) && isRecordKey(key) ? { authority, type, key } : null;
}
