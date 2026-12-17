import { recordCid } from '@atmo-dev/contrail-groups/client';
import type { GroupReadList } from '@atmo-dev/contrail-groups';
import { GROUP, CALENDAR, type fakeCalendar } from './group-calendar';
/** Simulate the authorized lists at the index boundary, retaining the real PDS write fixture. */
export function projectedCalendar(state: ReturnType<typeof fakeCalendar>['state']) {
	return {
		repo: (repo: unknown) => repo,
		changed: async () => {},
		open: async () => ({ read: false, reason: 'refused' }),
		async read({
			userDid,
			group,
			lists = []
		}: {
			userDid: string;
			group: string;
			lists?: GroupReadList[];
		}) {
			if (group !== GROUP) return new Promise(() => {});
			if (!state.readers.has(userDid) || !state.policy) return { read: false, reason: 'closed' };
			return {
				read: true,
				revision: 'test',
				view: { target: { published: { policy: state.policy } } },
				lists: await Promise.all(
					lists.map(async ({ collection, did, limit = 100, pages = 1 }) => {
						const entries = collection.endsWith('.event')
							? [
									...[...state.events].map(([key, value]) => [GROUP + '/' + key, value] as const),
									...state.memberEvents
								]
							: [...state.rsvps];
						const rows = entries.filter(
							([key]) =>
								(!did || key.startsWith(did + '/')) && !state.offWriters.has(key.split('/')[0])
						);
						const records = await Promise.all(
							rows.slice(0, limit * pages).map(async ([key, value]) => {
								const [author, rkey] = key.split('/');
								return {
									did: author,
									rkey,
									value,
									cid: await recordCid(value),
									uri: [CALENDAR, author, collection, rkey].join('/')
								};
							})
						);
						return { records, after: rows.length > records.length };
					})
				)
			};
		}
	};
}
