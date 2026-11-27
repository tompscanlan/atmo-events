import { error, redirect } from '@sveltejs/kit';
import { groupPath } from '#lib/groups/server/context.js';
import {
	finishGroupLink,
	groupSignInAvailable,
	hasGroupSession
} from '#lib/groups/server/sign-in.js';

// Where the group's host returns after a person approves this site as the group. It sets
// no cookie: the browser stays signed in as that person.
export async function GET({ url, locals }) {
	if (!groupSignInAvailable()) error(404, 'Not found');
	const result = await finishGroupLink(url.searchParams, locals.did);
	if (!result.ok) {
		console.error(`[groups] a group link was refused: ${result.reason}`);
		if (result.approvedAs) redirect(303, '/groups?link=other-group');
		// Asked to post from the group's page, which offers it to its members: back there.
		if (result.groupDid && result.then === 'post') {
			redirect(303, `${groupPath(result.groupDid)}?link=declined`);
		}
		// Someone approving their link again came from the group's page, which their link still
		// opens: back there, where the link is as it was. Anyone else, to the list, since the group's
		// page may be a 404 for them.
		const { groupDid } = result;
		const person = locals.did;
		if (groupDid && person && (await hasGroupSession(groupDid, person).catch(() => false))) {
			redirect(303, `${groupPath(groupDid)}?link=not-approved`);
		}
		redirect(303, '/groups?link=failed');
	}
	console.info(`[groups] ${result.groupDid} linked by ${locals.did}`);
	// Into the form for a new event when the approval lets atmo post; otherwise the group's page
	// says what the person's role allows.
	// A link that could not post was dropped: the page says what to do next.
	if (result.dropped) redirect(303, `${groupPath(result.groupDid)}?link=no-posting`);
	if (result.then === 'post' && result.canPost) {
		redirect(303, groupPath(result.groupDid, 'events/new'));
	}
	redirect(303, `${groupPath(result.groupDid)}?link=linked`);
}
