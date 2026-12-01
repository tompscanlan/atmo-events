<script lang="ts">
	import { Button, Label } from '@atmo-dev/kit';
	import { compressImage } from '@atmo-dev/kit/events-data';
	import { isHttpError } from '@sveltejs/kit';
	import { goto } from '$app/navigation';
	import { resolve } from '$app/paths';
	import GroupAvatar from '#lib/groups/components/GroupAvatar.svelte';
	import GroupSettingsFields from '#lib/groups/components/GroupSettingsFields.svelte';
	import { GROUP_PICTURE_BYTES, GROUP_PICTURE_TYPES } from '#lib/groups/fields.js';
	import { saveGroupSettings } from '#lib/groups/group.remote.js';

	let { data } = $props();

	let busy = $state(false);
	let failure: string | null = $state(null);
	let pictureInput: HTMLInputElement | undefined = $state();
	/** A picture picked here, not yet saved; null when the group's own is removed. Undefined keeps the
	 *  group's own as it is. */
	let picked: Blob | null | undefined = $state();
	let pickedUrl: string | null = $state(null);
	let pictureFailure: string | null = $state(null);
	let hasPicture = $derived(picked ? true : picked === null ? false : data.settings.picture);
	// A private group's picture is not served here, so only its icon shows until a new one is picked.
	let shownPicture = $derived(pickedUrl ?? (picked === null ? null : data.group.avatar));

	function setPicked(next: Blob | null | undefined) {
		if (pickedUrl) URL.revokeObjectURL(pickedUrl);
		picked = next;
		pickedUrl = next ? URL.createObjectURL(next) : null;
	}

	/** One the group host takes: a PNG, JPEG or WebP image of at most 2 MB. A larger one is made
	 *  smaller here first, as an event's image is. */
	async function pick(event: Event & { currentTarget: HTMLInputElement }) {
		const file = event.currentTarget.files?.[0];
		event.currentTarget.value = '';
		pictureFailure = null;
		if (!file) return;
		if (!GROUP_PICTURE_TYPES.includes(file.type)) {
			pictureFailure = 'Pick a PNG, JPEG or WebP image.';
			return;
		}
		try {
			const { blob } =
				file.size > GROUP_PICTURE_BYTES
					? await compressImage(file, GROUP_PICTURE_BYTES, 1024)
					: { blob: file };
			if (blob.size > GROUP_PICTURE_BYTES || !GROUP_PICTURE_TYPES.includes(blob.type)) {
				pictureFailure = 'That image is too large. Pick one up to 2 MB.';
				return;
			}
			setPicked(blob);
		} catch {
			pictureFailure = "That image couldn't be read. Try another.";
		}
	}

	async function save(event: SubmitEvent) {
		event.preventDefault();
		const form = new FormData(event.currentTarget as HTMLFormElement);
		busy = true;
		failure = null;
		try {
			await saveGroupSettings({
				groupDid: data.group.did,
				shownPublic: data.settings.public,
				settings: {
					name: String(form.get('name') ?? ''),
					description: String(form.get('description') ?? ''),
					website: String(form.get('website') ?? ''),
					joinPolicy: String(form.get('joinPolicy') ?? ''),
					public: form.get('visibility') === 'public'
				},
				...(picked === undefined
					? {}
					: {
							picture: picked && {
								bytes: Array.from(new Uint8Array(await picked.arrayBuffer())),
								mimeType: picked.type
							}
						})
			});
			setPicked(undefined);
			await goto(resolve('/(app)/groups/[actor]', { actor: data.group.did }), {
				invalidateAll: true
			});
		} catch (e) {
			// The server says why where it can: the form, the caller's role, or a broken link.
			failure =
				isHttpError(e, 400) || isHttpError(e, 403) || isHttpError(e, 502)
					? e.body.message
					: 'Saving did not work. Try again.';
		} finally {
			busy = false;
		}
	}
</script>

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
		<h1 class="text-base-900 dark:text-base-50 text-2xl font-bold">Settings</h1>

		{#if failure}<p role="alert" class="text-base-950 dark:text-base-50 mt-4 text-sm">
				{failure}
			</p>{/if}
		<form class="mt-6 space-y-5" onsubmit={save}>
			<div>
				<Label for="group-picture">Picture</Label>
				<div class="mt-1 flex flex-wrap items-center gap-3">
					<GroupAvatar name={data.group.name} src={shownPicture} size={72} />
					<input
						bind:this={pictureInput}
						id="group-picture"
						type="file"
						accept={GROUP_PICTURE_TYPES.join(',')}
						class="sr-only"
						onchange={pick}
					/>
					<Button
						type="button"
						size="sm"
						variant="secondary"
						disabled={busy}
						onclick={() => pictureInput?.click()}>Change picture</Button
					>
					{#if hasPicture}
						<Button
							type="button"
							size="sm"
							variant="ghost"
							disabled={busy}
							onclick={() => setPicked(null)}>Remove</Button
						>
					{/if}
					<p class="text-base-600 dark:text-base-400 w-full text-sm">
						PNG, JPEG or WebP, up to 2 MB.
					</p>
				</div>
				{#if pictureFailure}<p role="alert" class="text-base-950 dark:text-base-50 mt-2 text-sm">
						{pictureFailure}
					</p>{/if}
			</div>
			<GroupSettingsFields
				name={data.settings.name}
				description={data.settings.description ?? ''}
				website={data.settings.website ?? ''}
				joinPolicy={data.settings.joinPolicy ?? ''}
				isPublic={data.settings.public}
			/>
			<Button type="submit" variant="primary" disabled={busy}>Save</Button>
		</form>
	</div>
</div>
