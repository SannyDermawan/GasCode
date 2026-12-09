import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateCode, hashCode, normalizeCode, sameHash } from './codes.ts';

test('codes are 10 Crockford base32 chars shown as XXXXX-XXXXX', () => {
  const seen = new Set<string>();
  for (let i = 0; i < 2000; i++) {
    const c = generateCode();
    assert.match(c, /^[0-9A-HJKMNP-TV-Z]{5}-[0-9A-HJKMNP-TV-Z]{5}$/);
    seen.add(c);
  }
  assert.equal(seen.size, 2000, 'no collisions in 2000 draws of 50 bits');
});

test('normalization accepts sloppy input and rejects garbage', () => {
  assert.equal(normalizeCode('abcde fghjk'), 'ABCDE-FGHJK');
  assert.equal(normalizeCode('0o1il-22222'), '00111-22222');
  assert.equal(normalizeCode('ABCD-EFGH'), undefined);
  assert.equal(normalizeCode('UUUUU-UUUUU'), undefined);
});

test('hashing is keyed and comparison is exact', () => {
  const p1 = `0x${'11'.repeat(32)}` as const;
  const p2 = `0x${'22'.repeat(32)}` as const;
  assert.ok(sameHash(hashCode(p1, 'ABCDE-FGHJK'), hashCode(p1, 'ABCDE-FGHJK')));
  assert.ok(!sameHash(hashCode(p1, 'ABCDE-FGHJK'), hashCode(p2, 'ABCDE-FGHJK')));
  assert.ok(!sameHash(hashCode(p1, 'ABCDE-FGHJK'), hashCode(p1, 'ABCDE-FGHJM')));
});
