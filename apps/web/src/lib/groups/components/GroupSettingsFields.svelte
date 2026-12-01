<script lang="ts">
	import { Input, Label, Select, Textarea } from '@atmo-dev/kit';
	import { untrack } from 'svelte';
	import { GROUP_NAME_MAX, groupName } from '../fields';

	// Native names, so a plain form post and a script read the same fields.
	let {
		name,
		description,
		website,
		joinPolicy,
		isPublic
	}: {
		name: string;
		description: string;
		website: string;
		/** Empty for a join policy atmo does not know, offered to keep. */
		joinPolicy: string;
		isPublic: boolean;
	} = $props();

	// The form's starting value; the person's choice takes over from there.
	let visibility = $state(untrack(() => (isPublic ? 'public' : 'private')));

	/** The server's bound for a name, in graphemes and bytes, which `maxlength` cannot count. */
	function checkName(event: Event & { currentTarget: HTMLInputElement }) {
		const input = event.currentTarget;
		const tooLong = input.value.trim() !== '' && groupName(input.value) === null;
		input.setCustomValidity(tooLong ? `Up to ${GROUP_NAME_MAX} characters.` : '');
	}
</script>

<div>
	<Label for="group-name">Name</Label>
	<Input id="group-name" name="name" value={name} required oninput={checkName} />
</div>

<div>
	<Label for="group-description">About the group</Label>
	<Textarea id="group-description" name="description" value={description} rows={4} />
</div>

<div>
	<Label for="group-website">Website</Label>
	<Input
		id="group-website"
		name="website"
		type="url"
		value={website}
		placeholder="https://example.com"
	/>
</div>

<fieldset class="space-y-2">
	<legend class="text-sm font-medium">Who can see its name and description</legend>
	<label class="flex items-center gap-2 text-sm">
		<input type="radio" name="visibility" value="public" bind:group={visibility} />
		Anyone
	</label>
	<label class="flex items-center gap-2 text-sm">
		<input type="radio" name="visibility" value="private" bind:group={visibility} />
		Only its members
	</label>
	<p class="text-base-600 dark:text-base-400 text-sm">This doesn't change who sees its events.</p>
</fieldset>

<div>
	<Label for="group-join">How people join</Label>
	<Select id="group-join" name="joinPolicy" value={joinPolicy}>
		<!-- Empty: the group has a join policy atmo does not know, kept as it is. -->
		{#if joinPolicy === ''}<option value="">As it is now, set outside atmo</option>{/if}
		<option value="open">Anyone can join</option>
		<option value="approval">People ask, and an admin decides</option>
		<option value="invite">Only people an admin invites</option>
	</Select>
</div>
