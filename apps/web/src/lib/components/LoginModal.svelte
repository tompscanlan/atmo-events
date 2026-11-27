<script lang="ts" module>
	export const atProtoLoginModalState = $state({
		open: false,
		/** Set by a group's "Sign in to join", for the sign-in it starts alone. */
		groups: false,
		show({ groups = false }: { groups?: boolean } = {}) {
			this.groups = groups;
			this.open = true;
		},
		hide() {
			this.open = false;
		}
	});
</script>

<script lang="ts">
	import { login, signup } from '#lib/atproto/auth.svelte.js';
	import { LoginDialog, createActorSearch } from '@atmo-dev/kit';
	import { getLoginPermissions } from '#lib/atproto/settings.js';
	import { page } from '$app/state';
	const searchActors = createActorSearch();
	let meetingLogin = $derived(page.url.pathname === '/tools/meet');
	let context = $derived({
		meetings: meetingLogin,
		...(atProtoLoginModalState.groups ? { groups: true } : {})
	});
</script>

<LoginDialog
	bind:open={atProtoLoginModalState.open}
	{searchActors}
	persistRecentAccounts
	permissions={getLoginPermissions(context)}
	login={async (handle, _actor, options) => {
		await login(handle, { ...options, ...context });
		return true;
	}}
	signup={() => signup(context)}
/>
