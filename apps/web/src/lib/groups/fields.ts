// A group's fields as people type them, checked as the spec's lexicons bound them
// (org.atgrp.about, org.atgrp.config). Values and pure checks only, so the forms can import them.
import { GROUP_JOIN_POLICIES, type GroupJoinPolicy } from './ids';

export const GROUP_NAME_MAX = 64;
export const GROUP_DESCRIPTION_MAX = 2000;
/** A request to join's message. The spec's bound is 2000 graphemes, which 2000 characters never
 *  pass. */
export const JOIN_MESSAGE_MAX = 2000;

/** The types the about record takes for its picture, each one a browser shows as an image and
 *  never runs. */
export const GROUP_PICTURE_TYPES: readonly string[] = ['image/png', 'image/jpeg', 'image/webp'];
/** The about record's bound on its picture. */
export const GROUP_PICTURE_BYTES = 2_000_000;

const graphemes = new Intl.Segmenter();
const length = (value: string) => [...graphemes.segment(value)].length;
const bytes = (value: string) => new TextEncoder().encode(value).length;

/** `displayName`: more than spaces, at most 64 graphemes and 640 bytes. */
export function groupName(value: unknown): string | null {
	const name = typeof value === 'string' ? value.trim() : '';
	return name && length(name) <= GROUP_NAME_MAX && bytes(name) <= 640 ? name : null;
}

/** `description`: at most 2000 graphemes and 20000 bytes; empty is none. `undefined` when too long. */
export function groupDescription(value: unknown): string | null | undefined {
	const description = typeof value === 'string' ? value.trim() : '';
	if (!description) return null;
	return length(description) <= GROUP_DESCRIPTION_MAX && bytes(description) <= 20000
		? description
		: undefined;
}

/** `website`: an http or https URL, as the host requires; empty is none. `undefined` when it is
 *  not one. */
export function groupWebsite(value: unknown): string | null | undefined {
	const website = typeof value === 'string' ? value.trim() : '';
	if (!website) return null;
	try {
		const url = new URL(website);
		return /^https?:$/.test(url.protocol) ? url.href : undefined;
	} catch {
		return undefined;
	}
}

export function groupJoinPolicy(value: unknown): GroupJoinPolicy | null {
	return (GROUP_JOIN_POLICIES as readonly unknown[]).includes(value)
		? (value as GroupJoinPolicy)
		: null;
}
