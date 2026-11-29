import { describe, expect, it } from 'vitest';
import { parseSpaceUri, spaceUri } from './uri';

const DID = 'did:plc:hosthosthosthosthosthost';
const TYPE = 'community.lexicon.calendar.collection';

describe('a space URI', () => {
	it('is written in the at:space/ form and read back to the same parts', () => {
		const uri = spaceUri(DID, TYPE, '3lzz');
		expect(uri).toBe(`at:space/${DID}/${TYPE}/3lzz`);
		expect(parseSpaceUri(uri)).toEqual({ authority: DID, type: TYPE, key: '3lzz' });
	});

	it('takes any record key, up to 512 characters', () => {
		const key = `a-b_c~d.e:${'f'.repeat(502)}`;
		expect(parseSpaceUri(`at:space/${DID}/${TYPE}/${key}`)?.key).toBe(key);
	});

	it.each([
		['the older at:// form', `at://${DID}/space/${TYPE}/3lzz`],
		['a handle as its owner', `at:space/host.example.com/${TYPE}/3lzz`],
		['a malformed DID as its owner', `at:space/did:plc/${TYPE}/3lzz`],
		['a type that is not an NSID', `at:space/${DID}/calendar/3lzz`],
		['a key with a space in it', `at:space/${DID}/${TYPE}/3l zz`],
		['a key longer than 512 characters', `at:space/${DID}/${TYPE}/${'a'.repeat(513)}`],
		['the key “.”', `at:space/${DID}/${TYPE}/.`],
		['the key “..”', `at:space/${DID}/${TYPE}/..`],
		['no key', `at:space/${DID}/${TYPE}`],
		['a record’s URI in the space', `at:space/${DID}/${TYPE}/3lzz/${DID}/${TYPE}/3lzz`]
	])('is not read from %s', (_, uri) => {
		expect(parseSpaceUri(uri)).toBeNull();
	});
});
