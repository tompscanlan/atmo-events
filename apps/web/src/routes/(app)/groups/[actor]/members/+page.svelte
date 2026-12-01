<script lang="ts">
	import { Avatar, Badge, Button, Checkbox, Icon, Popover } from '@atmo-dev/kit';
	import { ChevronDown } from '@sketchyicons/svelte';
	import { isHttpError } from '@sveltejs/kit';
	import { invalidateAll } from '$app/navigation';
	import { resolve } from '$app/paths';
	import GroupAccessNotice from '#lib/groups/components/GroupAccessNotice.svelte';
	import {
		approveRequest,
		changeRole,
		denyRequest,
		removeFromGroup
	} from '#lib/groups/members.remote.js';
	import { isAdmin, shownRoles, type RosterEntry } from '#lib/groups/roster.js';

	let { data } = $props();

	let busy = $state(false);
	let failure: string | null = $state(null);

	const label = (entry: { did: string; handle: string | null }) =>
		entry.handle ? `@${entry.handle}` : entry.did;

	// Paths are resolved; the query string is appended to them.
	let moreUrl = $derived(
		data.state === 'roster' && data.next
			? `${resolve('/(app)/groups/[actor]/members', { actor: data.group.did })}?${new URLSearchParams({ cursor: data.next })}`
			: null
	);
	let host = $derived(data.group.hostSite?.name ?? 'the group host');

	/** A refusal the host gave comes back in words to show; anything else is generic. */
	async function act(run: () => Promise<unknown>) {
		busy = true;
		failure = null;
		try {
			await run();
			await invalidateAll();
		} catch (e) {
			failure =
				isHttpError(e, 400) || isHttpError(e, 403) || isHttpError(e, 409)
					? e.body.message
					: 'That did not work. Try again.';
		} finally {
			busy = false;
		}
	}
</script>

{#snippet sectionHeading(text: string)}
	<h2 class="text-base-900 dark:text-base-50 mt-8 text-lg font-semibold">{text}</h2>
{/snippet}

{#snippet member(entry: RosterEntry, muted: boolean)}
	<li
		class="border-base-200 dark:border-base-800 flex flex-wrap items-center gap-3 border-b py-2 last:border-b-0"
	>
		<Avatar name={label(entry)} size={32} />
		<span class="flex min-w-0 flex-1 flex-wrap items-center gap-2">
			<a
				href={resolve('/(app)/p/[actor]', { actor: entry.did })}
				class="{muted
					? 'text-base-600 dark:text-base-400'
					: 'text-base-900 dark:text-base-50'} min-w-0 truncate">{label(entry)}</a
			>
			{#if data.state === 'roster'}
				{#each shownRoles(entry, data.roles) as role (role.id)}<Badge>{role.name}</Badge>{/each}
			{/if}
		</span>
		{#if data.state === 'roster' && entry.did !== data.you}
			{#if data.manage.assign && data.assignable.length > 0}
				<!-- Each role given or taken on its own; member stays, as everyone in a group holds it. -->
				<Popover aria-label="Roles for {label(entry)}" side="bottom" align="end" class="w-60">
					{#snippet trigger({ props })}
						<Button {...props} size="sm" variant="secondary"
							>Roles <Icon img={ChevronDown} size={14} /></Button
						>
					{/snippet}
					<div class="flex flex-col gap-2 text-sm">
						<label class="text-base-600 dark:text-base-400 flex items-center gap-2">
							<Checkbox checked disabled />
							Member (everyone)
						</label>
						{#each data.assignable as role (role.id)}
							{@const holds = entry.roles.includes(role.id)}
							<label class="flex items-center gap-2">
								<Checkbox
									checked={holds}
									disabled={busy}
									onchange={(event) => {
										// It shows what they hold until the page reads it again.
										event.currentTarget.checked = holds;
										act(() =>
											changeRole({
												groupDid: data.group.did,
												did: entry.did,
												role: role.id,
												holds: !holds
											})
										);
									}}
								/>
								{role.name}
							</label>
						{/each}
					</div>
				</Popover>
			{/if}
			{#if data.manage.remove}
				<Button
					size="sm"
					variant="ghost"
					disabled={busy}
					onclick={() => act(() => removeFromGroup({ groupDid: data.group.did, did: entry.did }))}
					>Remove</Button
				>
			{/if}
		{/if}
	</li>
{/snippet}

<div class="min-h-screen px-6 py-12 sm:py-12">
	<div class="mx-auto max-w-2xl">
		<div class="mb-6">
			<a
				href={resolve('/(app)/groups/[actor]', { actor: data.group.did })}
				class="text-accent-600 hover:text-accent-700 dark:text-accent-400 dark:hover:text-accent-300 text-sm font-medium transition-colors"
			>
				&larr; {data.group.name}
			</a>
		</div>

		<h1 class="text-base-900 dark:text-base-50 text-2xl font-bold">Members</h1>

		{#if data.state === 'access' && data.you}
			<GroupAccessNotice
				access={data.access}
				did={data.you}
				purpose="To see who is in this group, atmo asks your server to act for you in groups."
				spacesServer={data.spacesServer}
			/>
		{:else if data.state === 'hidden'}
			<p class="text-base-600 dark:text-base-400 mt-6">{data.message}</p>
		{:else if data.state === 'roster'}
			{#if isAdmin(data.yours)}<p class="text-base-600 dark:text-base-400 mt-2 text-sm">
					You are an admin.
				</p>{/if}
			{#if failure}<p role="alert" class="text-base-950 dark:text-base-50 mt-4 text-sm">
					{failure}
				</p>{/if}

			{#if data.approve}
				<!-- Their roles may manage members, but their approval at the group host doesn't let
				     atmo do it: one made before atmo asked, or none yet. -->
				<form
					method="POST"
					action="/oauth/group/link"
					class="border-base-200 dark:border-base-800 mt-6 flex flex-wrap items-center gap-x-2 gap-y-1 rounded-2xl border p-4 text-sm"
				>
					<input type="hidden" name="group" value={data.group.did} />
					<input type="hidden" name="then" value="members" />
					<span class="text-base-700 dark:text-base-300">
						{data.approve === 'again'
							? `You approved atmo at ${host} before it could manage members. Approve again to manage them here.`
							: `Approve atmo at ${host} to manage members here.`}
					</span>
					<Button type="submit" size="sm" variant="secondary"
						>{data.approve === 'again' ? 'Approve again' : `Approve at ${host}`}</Button
					>
					<p class="text-base-600 dark:text-base-400 w-full">
						{host} will show what atmo asks to do as {data.group.name}. Approve it there, then
						you'll come back here.
					</p>
				</form>
			{/if}

			{#if data.manage.admit}
				{@render sectionHeading(
					data.requests?.length
						? `Asking to join (${data.requests.length}${data.moreRequests ? '+' : ''})`
						: 'Asking to join'
				)}
				{#if data.requests === null}
					<p class="text-base-600 dark:text-base-400 mt-2 text-sm" role="status">
						The requests could not be read right now. Try again shortly.
					</p>
				{:else if data.requests.length === 0}
					<p class="text-base-600 dark:text-base-400 mt-2 text-sm">Nobody is waiting.</p>
				{:else}
					<ul class="mt-2" aria-label="Asking to join">
						{#each data.requests as request (request.did)}
							<li
								class="border-base-200 dark:border-base-800 flex flex-wrap items-center gap-3 border-b py-2 last:border-b-0"
							>
								<Avatar name={label(request)} size={32} />
								<span class="min-w-0 flex-1">
									<a
										href={resolve('/(app)/p/[actor]', { actor: request.did })}
										class="text-base-900 dark:text-base-50 block truncate">{label(request)}</a
									>
									{#if request.message}<span
											class="text-base-600 dark:text-base-400 block text-sm whitespace-pre-line"
											>{request.message}</span
										>{/if}
								</span>
								<Button
									size="sm"
									disabled={busy}
									onclick={() =>
										act(() => approveRequest({ groupDid: data.group.did, did: request.did }))}
									>Approve</Button
								>
								<Button
									size="sm"
									variant="ghost"
									disabled={busy}
									onclick={() =>
										act(() => denyRequest({ groupDid: data.group.did, did: request.did }))}
									>Deny</Button
								>
							</li>
						{/each}
					</ul>
					{#if data.moreRequests}<p class="text-base-600 dark:text-base-400 mt-3 text-sm">
							These are the newest {data.requests.length}. Older requests are waiting too, and show
							here as these are decided.
						</p>{/if}
				{/if}
			{/if}

			{@render sectionHeading(
				data.next || data.paged ? 'Members' : `Members (${data.listed.length})`
			)}
			<ul class="mt-2" aria-label="Members">
				{#each data.listed as entry (entry.did)}
					{@render member(entry, false)}
				{/each}
			</ul>

			{#if data.unconfirmed.length > 0}
				{@render sectionHeading('Not confirmed yet')}
				<p class="text-base-600 dark:text-base-400 text-sm">
					Admitted, but they have not confirmed their membership yet, or their confirmation could
					not be read just now. Only those who can admit members see them.
				</p>
				<ul class="mt-2" aria-label="Not confirmed yet">
					{#each data.unconfirmed as entry (entry.did)}
						{@render member(entry, true)}
					{/each}
				</ul>
			{/if}

			{#if data.next || data.paged}
				<nav class="mt-8 flex flex-wrap gap-4 text-sm font-medium" aria-label="More members">
					{#if data.paged}<a
							href={resolve('/(app)/groups/[actor]/members', { actor: data.group.did })}
							class="text-accent-600 hover:text-accent-700 dark:text-accent-400 dark:hover:text-accent-300 transition-colors"
							>&larr; First page</a
						>{/if}
					{#if moreUrl}
						<!-- `moreUrl` is built from resolve(); the rule can't see through the query string. -->
						<!-- eslint-disable svelte/no-navigation-without-resolve -->
						<a
							href={moreUrl}
							class="text-accent-600 hover:text-accent-700 dark:text-accent-400 dark:hover:text-accent-300 transition-colors"
							>More members &rarr;</a
						>
						<!-- eslint-enable svelte/no-navigation-without-resolve -->
					{/if}
				</nav>
			{/if}

			{#if (data.manage.admit || data.manage.assign || data.manage.remove) && data.group.hostSite}
				<!-- What atmo leaves to the group host: in a new tab that can't reach back. -->
				<p class="text-base-600 dark:text-base-400 mt-10 text-sm">
					Invites, rules, moderation and other roles are managed at the group host.
					<!-- eslint-disable svelte/no-navigation-without-resolve -->
					<a
						href={data.group.hostSite.url}
						target="_blank"
						rel="noopener noreferrer"
						class="text-accent-600 hover:text-accent-700 dark:text-accent-400 dark:hover:text-accent-300 font-medium transition-colors"
						>Open {data.group.hostSite.name} <span aria-hidden="true">&nearr;</span></a
					><!-- eslint-enable svelte/no-navigation-without-resolve -->
				</p>
			{/if}
		{/if}
	</div>
</div>
