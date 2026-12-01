import { describe, expect, it } from 'vitest';
import {
	CONFIRMED_GROUPS_SCOPE,
	grantsRepoWrites,
	grantsRoles,
	grantsRoster,
	grantsSettings,
	GROUP_CALENDAR_POLICY_SCOPE,
	groupAbilities,
	linkIsUseful,
	holdsConfirmationGrant,
	holdsConfirmedGroups,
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
// The calendar set as a group host hands it back, expanded: a grant for each collection.
const WRITES = 'action=create&action=update&action=delete';
const EVENT_WRITES = `repo:community.lexicon.calendar.event?${WRITES}`;
const RSVP_WRITES = `repo:community.lexicon.calendar.rsvp?${WRITES}`;
/** Members-only events' scopes, as the host gives them back once the calendar space is there. */
const MEMBERS_ONLY = MEMBERS_ONLY_SCOPES.map((s) =>
	s.replace('authority=self', `authority=${GROUP}`)
);

describe('what a group session may do, by the scope its host granted', () => {
	it("lets an admin's session approved before atmo asked to manage members post, and manage none", () => {
		const scope = [
			'atproto',
			META_READ,
			EVENT_WRITES,
			RSVP_WRITES,
			'blob?accept=image/*',
			...MEMBERS_ONLY
		];
		expect(groupAbilities(scope.join(' '), GROUP)).toEqual({
			post: true,
			turnOnMembersOnly: true,
			membersOnly: true,
			readSpaceIndex: true,
			admit: false,
			assign: false,
			remove: false,
			settings: false,
			makeRole: false,
			calendarPolicy: false
		});
	});

	it('lets the session of a member whose role may post events, and no RSVPs, post', () => {
		const scope = ['atproto', META_READ, EVENT_WRITES, 'blob?accept=image/*'];
		expect(groupAbilities(scope.join(' '), GROUP)).toMatchObject({ post: true });
		expect(groupAbilities(`atproto ${META_READ} ${RSVP_WRITES}`, GROUP)).toMatchObject({
			post: false
		});
	});

	it("lets a member's session, which keeps only reads, do none of it", () => {
		// The host keeps of the calendar grant only what the space's policy gives a member: a read.
		const eventsRead = `space:community.lexicon.calendar.collection?authority=${GROUP}&skey=self&collection=community.lexicon.calendar.event&action=read`;
		const can = groupAbilities(`atproto ${META_READ} ${eventsRead}`, GROUP);
		expect(can).toEqual({
			post: false,
			turnOnMembersOnly: false,
			membersOnly: false,
			readSpaceIndex: false,
			admit: false,
			assign: false,
			remove: false,
			settings: false,
			makeRole: false,
			calendarPolicy: false
		});
		expect(linkIsUseful(can)).toBe(false);
	});

	// The admin set, as group-host 0.6.1 hands it back expanded for an admin: the members space's
	// part names memberships among other collections, beside the methods for join requests.
	const ADMIN_SET_GRANTED = [
		`space:org.atgrp.members?authority=${GROUP}&skey=self&collection=org.atgrp.rule&collection=org.atgrp.labeler&collection=org.atgrp.role&collection=org.atgrp.membership&collection=com.atproto.label.record&action=read&action=create&action=update&action=delete`,
		`space:org.atgrp.members?authority=${GROUP}&skey=self&action=read&manage=update`,
		'rpc:org.atgrp.listJoinRequests?aud=*',
		'rpc:org.atgrp.denyJoinRequest?aud=*'
	];

	it("lets an admin's session, granted the admin set, approve, deny, change roles and remove", () => {
		const scope = ['atproto', META_READ, EVENT_WRITES, ...MEMBERS_ONLY, ...ADMIN_SET_GRANTED];
		expect(groupAbilities(scope.join(' '), GROUP)).toMatchObject({
			post: true,
			admit: true,
			assign: true,
			remove: true
		});
	});

	it('manages members only as far as the granted membership writes and methods go', () => {
		const memberships = (actions: string, group = GROUP) =>
			`space:org.atgrp.members?authority=${group}&skey=self&collection=org.atgrp.membership&${actions}`;
		const methods = ['rpc:org.atgrp.listJoinRequests?aud=*', 'rpc:org.atgrp.denyJoinRequest?aud=*'];
		// A moderator's part of the set: removing only.
		expect(grantsRoster(memberships('action=read&action=delete'), GROUP)).toEqual({
			admit: false,
			assign: false,
			remove: true
		});
		// Admitting takes the create and both of the join requests' methods.
		expect(grantsRoster(memberships('action=read&action=create'), GROUP).admit).toBe(false);
		expect(
			grantsRoster([memberships('action=read&action=create'), ...methods].join(' '), GROUP).admit
		).toBe(true);
		// Another group's members space, or managing the space itself, writes no memberships here.
		const elsewhere = grantsRoster(memberships('action=update', 'did:plc:other'), GROUP);
		expect(elsewhere.assign).toBe(false);
		const manage = `space:org.atgrp.members?authority=${GROUP}&skey=self&manage=update`;
		expect(grantsRoster(manage, GROUP)).toEqual({ admit: false, assign: false, remove: false });
	});

	// The admin set's meta-space part, as group-host 0.6.1 hands it back expanded for an admin.
	const META_SET_GRANTED = [
		`space:org.atgrp.meta?authority=${GROUP}&skey=self&collection=org.atgrp.about&collection=org.atgrp.config&collection=com.atproto.label.record&action=read&action=create&action=update&action=delete`,
		`space:org.atgrp.meta?authority=${GROUP}&skey=self&action=read&manage=update`
	];

	it("lets an admin's session, granted the admin set, change the settings, and keeps a link that does only that", () => {
		const can = groupAbilities(['atproto', META_READ, ...META_SET_GRANTED].join(' '), GROUP);
		expect(can).toMatchObject({ settings: true, post: false, admit: false });
		expect(linkIsUseful(can)).toBe(true);
	});

	it('changes the settings only with the about record, the config and the policy all granted', () => {
		const [records, policy] = META_SET_GRANTED;
		const about = records.replace('&collection=org.atgrp.config', '');
		const readOnly = records.replace(/&action=(create|update|delete)/g, '');
		expect(grantsSettings(`${about} ${policy}`, GROUP)).toBe(false);
		expect(grantsSettings(`${readOnly} ${policy}`, GROUP)).toBe(false);
		expect(grantsSettings(records, GROUP)).toBe(false);
		// Another group's meta space is none of this group's.
		const theirs = META_SET_GRANTED.map((t) => t.replace(GROUP, 'did:plc:other')).join(' ');
		expect(grantsSettings(theirs, GROUP)).toBe(false);
	});

	it("lets an admin's session, granted the admin set and the calendar's policy, make a role and let it post members-only events", () => {
		const policy = GROUP_CALENDAR_POLICY_SCOPE.replace('authority=self', `authority=${GROUP}`);
		expect(grantsRoles([...ADMIN_SET_GRANTED, policy].join(' '), GROUP)).toEqual({
			makeRole: true,
			calendarPolicy: true
		});
		// Writing memberships alone makes no role, and making the calendar changes no policy.
		const memberships = `space:org.atgrp.members?authority=${GROUP}&skey=self&collection=org.atgrp.membership&action=create`;
		expect(grantsRoles([memberships, ...MEMBERS_ONLY].join(' '), GROUP)).toEqual({
			makeRole: false,
			calendarPolicy: false
		});
		// Another group's calendar is none of this group's.
		expect(grantsRoles(policy.replace(GROUP, 'did:plc:other'), GROUP).calendarPolicy).toBe(false);
	});

	it('takes any read of the members space as a read of its index, which a read of a space is', () => {
		const read = (query: string) =>
			groupAbilities(`atproto ${META_READ} space:org.atgrp.members?${query}`, GROUP).readSpaceIndex;
		const at = `authority=${GROUP}&skey=self`;
		expect(read(`${at}&action=read`)).toBe(true);
		// Named to the index's collection, or to another.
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

	it('counts a repo grant it cannot decode as none, and still reads the others', () => {
		const event = 'community.lexicon.calendar.event';
		expect(grantsRepoWrites('repo:%E0%A4%A', event)).toBe(false);
		expect(groupAbilities(`atproto repo:%E0%A4%A ${META_READ}`, GROUP)).toMatchObject({
			post: false
		});
		expect(grantsRepoWrites(`repo:%E0%A4%A repo:${event}`, event)).toBe(true);
		expect(groupAbilities(`atproto repo:%E0%A4%A ${REPO}`, GROUP)).toMatchObject({ post: true });
	});

	it('counts no other kind of grant', () => {
		const event = 'community.lexicon.calendar.event';
		expect(
			grantsRepoWrites(`atproto space:x.y?collection=${event} rpc:${event}?aud=*`, event)
		).toBe(false);
		expect(grantsRepoWrites('', event)).toBe(false);
	});
});

/** The participate set's grants that a group page needs, one by one, with the host's two methods. */
const ONE_BY_ONE = [
	'space:org.atgrp.meta?authority=*&skey=self&action=read',
	'space:org.atgrp.members?authority=*&skey=self&collection=org.atgrp.confirmation&action=read&action=create&action=delete',
	'rpc?lxm=org.atgrp.requestJoin&lxm=org.atgrp.cancelJoinRequest&lxm=org.atgrp.leaveGroup&aud=*',
	YOUR_GROUPS_SCOPE,
	JOIN_REQUEST_SCOPE
];

describe("a person's group permissions, as asked", () => {
	it("are the spec's set, with the group host's two methods it lacks", () => {
		expect(PARTICIPATE_SCOPES).toEqual([
			'include:org.atgrp.authParticipate',
			'rpc:org.atgrp.internal.getActorGroups?aud=*',
			'rpc:org.atgrp.internal.getJoinRequest?aud=*',
			'space:org.atgrp.members?authority=*&action=read_self'
		]);
		expect(JOIN_SCOPES).toEqual([...PARTICIPATE_SCOPES, GUEST_SCOPE]);
		// The set itself grants nothing until a PDS hands it back expanded.
		expect(holdsParticipate(['atproto', ...PARTICIPATE_SCOPES].join(' '))).toBe(false);
	});

	it('are held as the same grants one by one, each of them needed', () => {
		const all = ['atproto', ...ONE_BY_ONE].join(' ');
		expect(holdsParticipate(all)).toBe(true);
		// Each method of the membership grant too, not only the grant as a whole.
		for (const method of ['requestJoin', 'cancelJoinRequest', 'leaveGroup']) {
			expect(holdsParticipate(all.replace(`lxm=org.atgrp.${method}&`, '')), method).toBe(false);
		}
		for (const left of ONE_BY_ONE) {
			const rest = ONE_BY_ONE.filter((scope) => scope !== left);
			expect(holdsParticipate(['atproto', ...rest].join(' ')), left).toBe(false);
		}
	});

	it('are held without listing the groups they confirmed in, as granted before it was asked', () => {
		const before = ['atproto', ...ONE_BY_ONE, GUEST_SCOPE];
		expect(holdsParticipate(before.join(' '))).toBe(true);
		expect(holdsConfirmedGroups(before.join(' '))).toBe(false);
		expect(holdsConfirmedGroups([...before, CONFIRMED_GROUPS_SCOPE].join(' '))).toBe(true);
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

	it('is held by a sign-in granted all of it, the group permissions one by one or as a PDS hands them back', () => {
		expect(holdsJoin(['atproto', ...ONE_BY_ONE, ...LATER].join(' '))).toBe(true);
		expect(holdsJoin([PARTICIPATE_EXPANDED, ...LATER].join(' '))).toBe(true);
	});

	it.each(LATER)(
		'is not held without %s, by a sign-in the group page still counts as holding the group permissions',
		(later) => {
			const before = [PARTICIPATE_EXPANDED, ...LATER.filter((scope) => scope !== later)].join(' ');
			expect(holdsParticipate(before)).toBe(true);
			expect(holdsJoin(before)).toBe(false);
		}
	);
});
