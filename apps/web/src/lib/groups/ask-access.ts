// Sends the person to their own server to let atmo act for them in groups, and back to the page
// they are on, with their DID in the address so the page can tell what their server answered.
import { requestPermissions } from '@svelte-atproto/oauth/client';
import { JOIN_SCOPES } from './scopes';
import { askedReturnTo } from './permissions-asked';

export async function askGroupAccess(did: string): Promise<void> {
	const back = location.pathname + location.search;
	await requestPermissions([...JOIN_SCOPES], { returnTo: askedReturnTo(back, did) });
}
