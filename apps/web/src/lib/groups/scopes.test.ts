import { describe, expect, it } from 'vitest';
import {
	CONFIRMED_GROUPS_SCOPE,
	grantsRepoWrites,
	groupAbilities,
	holdsConfirmationGrant,
	holdsConfirmedGroups,
	holdsEveryAbility,
	holdsMetaRead,
	holdsParticipate,
	holdsRpc,
	MEMBERS_ONLY_SCOPES,
	JOIN_SCOPES,
	PARTICIPATE_SCOPES,
	YOUR_GROUPS_SCOPE,
	JOIN_REQUEST_SCOPE,
	holdsJoin
} from './scopes';
import { GUEST_SCOPE } from '#lib/private-events/scopes.js';

const GROUP = 'did:plc:group';
const META_READ = `space:org.atgrp.meta?authority=${GROUP}&skey=self&action=read`;
const REPO = 'repo?collection=community.lexicon.calendar.event';
/** Members-only events' scopes, as the host gives them back once the calendar space is there. */
const MEMBERS_ONLY = MEMBERS_ONLY_SCOPES.map((s) =>
	s.replace('authority=self', `authority=${GROUP}`)
);

describe('what a group session may do, by the scope its host granted', () => {
	it("lets an admin's session, which keeps every grant asked, post", () => {
		const scope = ['atproto', META_READ, REPO, 'blob?accept=image/*', ...MEMBERS_ONLY].join(' ');
		expect(groupAbilities(scope, GROUP)).toEqual({
			post: true,
			turnOnMembersOnly: true,
			membersOnly: true,
			readSpaceIndex: true
		});
	});

	it("lets a member's session, which keeps only reads, do none of it", () => {
		// The host keeps of the calendar grant only what the space's policy gives a member: a read.
		const eventsRead = `space:community.lexicon.calendar.collection?authority=${GROUP}&skey=self&collection=community.lexicon.calendar.event&action=read`;
		expect(groupAbilities(`atproto ${META_READ} ${eventsRead}`, GROUP)).toEqual({
			post: false,
			turnOnMembersOnly: false,
			membersOnly: false,
			readSpaceIndex: false
		});
	});

	it('takes any read of the members space as a read of its index, which a read of a space is', () => {
		const read = (query: string) =>
			groupAbilities(`atproto ${META_READ} space:org.atgrp.members?${query}`, GROUP).readSpaceIndex;
		const at = `authority=${GROUP}&skey=self`;
		expect(read(`${at}&action=read`)).toBe(true);
		// As a link approved before asked it, named to the index's collection, or as named to another.
		expect(read(`${at}&collection=org.atgrp.space&action=read`)).toBe(true);
		expect(read(`${at}&collection=org.atgrp.other&action=read`)).toBe(true);
		expect(read(`authority=did:plc:other&skey=self&action=read`)).toBe(false);
		expect(read(`${at}&action=read_self`)).toBe(false);
	});

	it("recognises the calendar's grants when the host names them to the calendar's own key", () => {
		const keyed = MEMBERS_ONLY.map((token) =>
			token.startsWith('space:community.lexicon.calendar.collection?')
				? token.replace('authority=', 'skey=3lwikicalendar&authority=')
				: token
		);
		expect(keyed.join(' ')).toContain('skey=3lwikicalendar');
		expect(groupAbilities(['atproto', META_READ, ...keyed].join(' '), GROUP)).toMatchObject({
			turnOnMembersOnly: true,
			membersOnly: true
		});
		// Another group's calendar, at any key, is still none of this group's.
		const theirs = keyed.map((token) =>
			token.replace(`authority=${GROUP}`, 'authority=did:plc:other')
		);
		expect(groupAbilities(['atproto', ...theirs].join(' '), GROUP)).toMatchObject({
			turnOnMembersOnly: false,
			membersOnly: false
		});
	});

	it('asks to make the calendar as the group and read it, and by that grant to write nothing there', () => {
		const making = MEMBERS_ONLY_SCOPES.filter((s) => s.includes('manage='));
		// Naming no action would ask to write as the group to every collection the calendar's type
		// declares, members' RSVPs among them.
		expect(making).toEqual([
			'space:community.lexicon.calendar.collection?authority=self&action=read&manage=create'
		]);
	});

	it('takes a link granted the earlier, wider grant to make the calendar as holding everything', () => {
		const earlier = MEMBERS_ONLY.map((token) => token.replace('&action=read&manage=', '&manage='));
		expect(earlier[0]).toBe(
			`space:community.lexicon.calendar.collection?authority=${GROUP}&manage=create`
		);
		const can = groupAbilities(
			['atproto', META_READ, REPO, 'blob?accept=image/*', ...earlier].join(' '),
			GROUP
		);
		expect(holdsEveryAbility(can)).toBe(true);
	});

	it('reads each form a repo grant takes', () => {
		const event = 'community.lexicon.calendar.event';
		expect(grantsRepoWrites(`repo:${event}`, event)).toBe(true);
		expect(grantsRepoWrites('repo:*', event)).toBe(true);
		expect(grantsRepoWrites(`repo?collection=${event}`, event)).toBe(true);
		expect(grantsRepoWrites(`repo:${encodeURIComponent(event)}`, event)).toBe(true);
		expect(grantsRepoWrites(`repo:org.atgrp.declaration`, event)).toBe(false);
	});

	it('needs every write a post makes: create, update and delete', () => {
		const event = 'community.lexicon.calendar.event';
		expect(grantsRepoWrites(`repo:${event}?action=create&action=update`, event)).toBe(false);
		expect(
			grantsRepoWrites(
				`repo:${event}?action=create&action=update repo:${event}?action=delete`,
				event
			)
		).toBe(true);
	});

	it('counts no other kind of grant', () => {
		const event = 'community.lexicon.calendar.event';
		expect(
			grantsRepoWrites(`atproto space:x.y?collection=${event} rpc:${event}?aud=*`, event)
		).toBe(false);
		expect(grantsRepoWrites('', event)).toBe(false);
	});
});

describe("a person's group permissions, as asked", () => {
	it('are exactly what the code calls, for any group host', () => {
		expect(PARTICIPATE_SCOPES).toEqual([
			'space:org.atgrp.meta?authority=*&skey=self&action=read',
			'space:org.atgrp.members?authority=*&skey=self&collection=org.atgrp.confirmation&action=read&action=create&action=delete',
			'rpc?lxm=org.atgrp.requestJoin&lxm=org.atgrp.cancelJoinRequest&lxm=org.atgrp.leaveGroup&aud=*',
			'rpc:org.atgrp.internal.getActorGroups?aud=*',
			'rpc:org.atgrp.internal.getJoinRequest?aud=*',
			'space:org.atgrp.members?authority=*&action=read_self'
		]);
		expect(JOIN_SCOPES).toEqual([...PARTICIPATE_SCOPES, GUEST_SCOPE]);
		const all = JOIN_SCOPES.join(' ');
		expect(all).not.toContain('include:');
		expect(all).not.toContain('inbox');
		expect(all).not.toContain('org.atgrp.mod.');
		expect(PARTICIPATE_SCOPES.join(' ')).not.toContain('action=update');
	});

	it('are held as asked', () => {
		const all = ['atproto', ...JOIN_SCOPES].join(' ');
		expect(holdsParticipate(all)).toBe(true);
		// Each method of the membership grant too, not only the grant as a whole.
		for (const method of ['requestJoin', 'cancelJoinRequest', 'leaveGroup']) {
			expect(holdsParticipate(all.replace(`lxm=org.atgrp.${method}&`, '')), method).toBe(false);
		}
		for (const left of PARTICIPATE_SCOPES.filter((scope) => scope !== CONFIRMED_GROUPS_SCOPE)) {
			const rest = PARTICIPATE_SCOPES.filter((scope) => scope !== left);
			expect(holdsParticipate(['atproto', ...rest].join(' ')), left).toBe(false);
		}
	});

	it('are held without listing the groups they confirmed in, as granted before it was asked', () => {
		const before = ['atproto', ...JOIN_SCOPES.filter((scope) => scope !== CONFIRMED_GROUPS_SCOPE)];
		expect(holdsParticipate(before.join(' '))).toBe(true);
		expect(holdsConfirmedGroups(before.join(' '))).toBe(false);
		expect(holdsConfirmedGroups(['atproto', ...JOIN_SCOPES].join(' '))).toBe(true);
	});
});

// The spec's org.atgrp.authParticipate as a PDS hands it back expanded, each parameter left at its
// default dropped (all four actions, here), with "your groups" and the request read back as asked.
const PARTICIPATE_EXPANDED = [
	'atproto',
	'space:org.atgrp.meta?authority=*&skey=self&action=read',
	'space:org.atgrp.members?authority=*&skey=self&collection=org.atgrp.confirmation',
	'space:org.atgrp.inbox?skey=self&action=read&manage=create',
	'rpc?lxm=org.atgrp.requestJoin&lxm=org.atgrp.cancelJoinRequest&lxm=org.atgrp.leaveGroup&lxm=org.atgrp.mod.submitReport&lxm=org.atgrp.mod.submitAppeal&lxm=org.atgrp.mod.querySelfHistory&aud=*',
	YOUR_GROUPS_SCOPE,
	JOIN_REQUEST_SCOPE
].join(' ');

describe("a person's group permissions, as their PDS granted them", () => {
	it('reads the expanded participate set and "your groups" as all a group page needs', () => {
		expect(holdsParticipate(PARTICIPATE_EXPANDED)).toBe(true);
		expect(holdsParticipate(PARTICIPATE_EXPANDED.replace(YOUR_GROUPS_SCOPE, ''))).toBe(false);
		expect(holdsParticipate('atproto include:community.lexicon.calendar.authFull')).toBe(false);
	});

	it("needs a meta read for any group, not the signer's own", () => {
		expect(holdsMetaRead('space:org.atgrp.meta?action=read')).toBe(false);
		expect(holdsMetaRead('space:org.atgrp.meta?authority=*&action=read')).toBe(true);
		expect(holdsMetaRead('space:org.atgrp.meta?authority=*&skey=other&action=read')).toBe(false);
		expect(holdsMetaRead('space:org.atgrp.meta?authority=*&action=create')).toBe(false);
	});

	it("needs a grant naming the confirmation for the person's own, for any group or this one", () => {
		const anyGroup = 'space:org.atgrp.members?authority=*&collection=org.atgrp.confirmation';
		expect(holdsConfirmationGrant(anyGroup, 'create')).toBe(true);
		expect(holdsConfirmationGrant(anyGroup, 'delete', GROUP)).toBe(true);
		const oneGroup = anyGroup.replace('authority=*', `authority=${GROUP}`);
		expect(holdsConfirmationGrant(oneGroup, 'create', GROUP)).toBe(true);
		expect(holdsConfirmationGrant(oneGroup, 'create')).toBe(false);
		expect(holdsConfirmationGrant(oneGroup, 'create', 'did:plc:other')).toBe(false);
		const readOnly = 'space:org.atgrp.members?authority=*&action=read';
		expect(holdsConfirmationGrant(readOnly, 'create')).toBe(false);
		const membership = anyGroup.replace('org.atgrp.confirmation', 'org.atgrp.membership');
		expect(holdsConfirmationGrant(membership, 'create')).toBe(false);
	});

	it('lists the groups they confirmed in only with a grant for every group at any key', () => {
		// Their PDS checks a listing as a read of every space of the type, whatever its key.
		expect(holdsConfirmedGroups('space:org.atgrp.members?authority=*&action=read')).toBe(true);
		expect(holdsConfirmedGroups('space:*?authority=*&action=read_self')).toBe(true);
		expect(holdsConfirmedGroups(PARTICIPATE_EXPANDED)).toBe(false);
		expect(
			holdsConfirmedGroups(CONFIRMED_GROUPS_SCOPE.replace('authority=*', `authority=${GROUP}`))
		).toBe(false);
		expect(holdsConfirmedGroups(`${CONFIRMED_GROUPS_SCOPE}&skey=self`)).toBe(false);
		expect(holdsConfirmedGroups(CONFIRMED_GROUPS_SCOPE.replace('read_self', 'create'))).toBe(false);
	});

	it('reads an rpc grant in either form, for any audience, for that method alone', () => {
		expect(holdsRpc(YOUR_GROUPS_SCOPE, 'org.atgrp.internal.getActorGroups')).toBe(true);
		expect(holdsRpc('rpc?lxm=org.atgrp.leaveGroup&aud=*', 'org.atgrp.leaveGroup')).toBe(true);
		expect(holdsRpc('rpc?lxm=org.atgrp.leaveGroup', 'org.atgrp.leaveGroup')).toBe(false);
		expect(holdsRpc(YOUR_GROUPS_SCOPE, 'org.atgrp.requestJoin')).toBe(false);
	});
});

describe('what joining asks for', () => {
	/** What it asks beyond the group permissions, which a sign-in granted before it was asked lacks. */
	const LATER = [GUEST_SCOPE, CONFIRMED_GROUPS_SCOPE];

	it('is held by a sign-in granted all of it, the group permissions as asked or as a PDS hands them back', () => {
		expect(holdsJoin(['atproto', ...JOIN_SCOPES].join(' '))).toBe(true);
		expect(holdsJoin([PARTICIPATE_EXPANDED, ...LATER].join(' '))).toBe(true);
	});

	it.each(LATER)(
		'is not held without %s, by a sign-in the group page still counts as holding the group permissions',
		(later) => {
			const before = ['atproto', ...JOIN_SCOPES.filter((scope) => scope !== later)].join(' ');
			expect(holdsParticipate(before)).toBe(true);
			expect(holdsJoin(before)).toBe(false);
		}
	);
});
