import { error, redirect } from '@sveltejs/kit';
import { resolveGroup } from '#lib/groups/server/group.js';
import {
	allowedHostOrigin,
	groupHostInfo,
	hostBlocked,
	NotAGroupHost
} from '#lib/groups/server/host-api.js';
import { groupPath } from '#lib/groups/server/context.js';
import {
	groupSignInAvailable,
	hasGroupSession,
	linkDestination,
	startGroupLink
} from '#lib/groups/server/sign-in.js';

// Starts signing in as a group, at whichever group host it is at, unless that host is one this
// site does not ask or a server that is no group host (`groupHostInfo`), as joining checks. The
// group host decides who may: it turns away anyone without a role in the group. `then` names where
// to go once approved, from a fixed set.
export async function POST({ request, locals }) {
	if (!groupSignInAvailable()) error(404, 'Not found');
	if (!locals.did) redirect(303, '/login');

	const form = await request.formData();
	const value = form.get('group');
	const then = linkDestination(form.get('then'));
	const actor = typeof value === 'string' ? value.trim().replace(/^@/, '') : '';
	const group = actor ? await resolveGroup(actor) : null;
	if (group && hostBlocked(group.pds)) redirect(303, '/groups?link=blocked');
	const origin = group ? allowedHostOrigin(group.pds) : null;
	if (!group || !origin) redirect(303, '/groups?link=not-here');

	let url: URL;
	try {
		await groupHostInfo(origin);
		url = await startGroupLink(group.did, locals.did, then);
	} catch (e) {
		// An ordinary PDS is never asked for the group permissions.
		if (e instanceof NotAGroupHost) redirect(303, '/groups?link=not-here');
		console.error(`[groups] starting a link to ${group.did} failed:`, e);
		// Approving a link again starts on the group's page, which their link still opens, as does
		// asking to post, which the page offers its members.
		const held = then || (await hasGroupSession(group.did, locals.did).catch(() => false));
		redirect(303, held ? `${groupPath(group.did)}?link=unreachable` : '/groups?link=failed');
	}
	// The OAuth client built it from the group's authorization server, not from input.
	redirect(303, url.toString(), { external: true });
}
