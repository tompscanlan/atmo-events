import { describe, expect, it } from 'vitest';
import { membershipDid, membershipRkey } from './ids';
import { defaultRoles, memberActionsOf, membershipRoles, menuRoles, rolesWith } from './roster';

describe('a membership', () => {
	it('always holds member, keeps roles this site does not change, and gives or takes one', () => {
		expect(rolesWith(['member'], 'admin', true)).toEqual(['member', 'admin']);
		expect(rolesWith(['admin', 'member', 'event-poster'], 'admin', false)).toEqual([
			'member',
			'event-poster'
		]);
		expect(rolesWith(['event-poster'], 'admin', false)).toEqual(['member', 'event-poster']);
		expect(rolesWith(['admin'], 'admin', true)).toEqual(['member', 'admin']);
		expect(rolesWith(['member', 'admin'], 'event-poster', true)).toEqual([
			'member',
			'admin',
			'event-poster'
		]);
		// Never without member.
		expect(rolesWith(['member', 'admin'], 'member', false)).toEqual(['member', 'admin']);
	});

	it('offers in the Roles menu admin, then Event poster, then the other roles, never member', () => {
		const roles = [
			{ id: 'admin', name: 'admin' },
			{ id: 'member', name: 'member' },
			{ id: 'steward', name: 'Steward' }
		];
		expect(menuRoles(roles, true).map((role) => role.name)).toEqual([
			'admin',
			'Event poster',
			'Steward'
		]);
		// Not offered before the group has it to a link that may not make it.
		expect(menuRoles(roles, false).map((role) => role.id)).toEqual(['admin', 'steward']);
		// One made at the group host is offered by its own name, whatever the link may make.
		const made = [...roles, { id: 'event-poster', name: 'Posters' }];
		expect(menuRoles(made, false).map((role) => role.name)).toEqual([
			'admin',
			'Posters',
			'Steward'
		]);
	});

	it('gives on request the roles marked default, as the group host does on an open join', () => {
		const marked = (rkey: string, mark: unknown = true) => ({ rkey, value: { default: mark } });
		// None marked: `member`.
		expect(defaultRoles([marked('admin', false), { rkey: 'member', value: {} }])).toEqual([
			'member'
		]);
		// In the order listed, `member` where it is listed.
		expect(defaultRoles([marked('aide'), marked('member'), marked('rider')])).toEqual([
			'aide',
			'member',
			'rider'
		]);
		// `member` first when it is not marked; only a real `true` marks one.
		expect(defaultRoles([marked('rider'), marked('admin', 'true')])).toEqual(['member', 'rider']);
	});

	it('reads its roles once each, and none from a record without a list', () => {
		expect(membershipRoles({ roles: ['member', 'admin', 'member', 3, ''] })).toEqual([
			'member',
			'admin'
		]);
		expect(membershipRoles({ createdAt: 'x' })).toBeNull();
	});

	it("is keyed by the member's DID, a did:web port written plain, and read back encoded", () => {
		for (const did of ['did:plc:bob', 'did:web:pds.example%3A8443', 'did:web:a.example']) {
			expect(membershipDid(membershipRkey(did))).toBe(did);
		}
		expect(membershipDid('did:web:pds.example:8443:u:bob')).toBe(
			'did:web:pds.example%3A8443:u:bob'
		);
		expect(membershipDid('did:web:pds.example:u:bob')).toBe('did:web:pds.example:u:bob');
	});
});

describe('what a person’s roles let them do to memberships, as the group host reads them', () => {
	const role = (rkey: string, ...permissions: string[]) => ({ rkey, value: { permissions } });
	const records = [
		role('admin', 'include:org.atgrp.authManageAdmin', 'repo:community.lexicon.calendar.event'),
		role('member'),
		role('event-poster', 'repo:community.lexicon.calendar.event'),
		role('moderator', 'include:org.atgrp.authModerate'),
		role('doorkeeper', 'space:org.atgrp.members?collection=org.atgrp.membership&action=create'),
		role('steward', 'space:org.atgrp.members?manage=update', 'space:*?collection=org.atgrp.rule')
	];
	const none = { admit: false, assign: false, remove: false };

	it('gives an admin every membership write, by the admin set its role holds', () => {
		expect(memberActionsOf(['member', 'admin'], records)).toEqual({
			admit: true,
			assign: true,
			remove: true
		});
	});

	it('gives a poster or a plain member none, and only counts the roles they hold', () => {
		expect(memberActionsOf(['member', 'event-poster'], records)).toEqual(none);
		expect(memberActionsOf(['member'], records)).toEqual(none);
		// The admin role exists, but they don't hold it.
		expect(memberActionsOf(['member', 'unknown'], records)).toEqual(none);
	});

	it('reads the moderation set as removing, and a members-space permission by its actions', () => {
		expect(memberActionsOf(['moderator'], records)).toEqual({ ...none, remove: true });
		expect(memberActionsOf(['doorkeeper'], records)).toEqual({ ...none, admit: true });
		// Managing the space, or writing other collections, writes no memberships.
		expect(memberActionsOf(['steward'], records)).toEqual(none);
		// Every collection of every space, with every action, does.
		expect(memberActionsOf(['all'], [role('all', 'space:*')])).toEqual({
			admit: true,
			assign: true,
			remove: true
		});
	});
});
