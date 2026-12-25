import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeEmail,
  normalizeUsername,
  validateUsername,
  parseIdentifier,
  buildIdentifierQuery,
  maskEmailAddress,
} from './authIdentifier.js';

test('normalizeEmail and normalizeUsername clean whitespace and casing', () => {
  assert.equal(normalizeEmail('  User@Example.COM '), 'user@example.com');
  assert.equal(normalizeUsername('  @Rahul_Store.01 '), 'rahul_store.01');
});

test('validateUsername accepts valid usernames and rejects invalid ones', () => {
  assert.deepEqual(validateUsername('Rahul_Store-1.0'), {
    valid: true,
    username: 'rahul_store-1.0',
  });
  assert.deepEqual(validateUsername('@admin_01'), {
    valid: true,
    username: 'admin_01',
  });
  assert.equal(validateUsername('ab').valid, false);
  assert.equal(validateUsername('a'.repeat(31)).valid, false);
  assert.equal(validateUsername('bad name').valid, false);
  assert.equal(validateUsername('bad@name').valid, false);
  assert.equal(validateUsername('bad!name').valid, false);
});

test('parseIdentifier respects precedence identifier > email > username', () => {
  assert.equal(
    parseIdentifier({ identifier: 'One', email: 'two@x.com', username: 'three' }).normalized,
    'one'
  );
  assert.equal(
    parseIdentifier({ email: 'Two@X.com', username: 'three' }).normalized,
    'two@x.com'
  );
  assert.equal(
    parseIdentifier({ username: 'Three' }).normalized,
    'three'
  );
});

test('buildIdentifierQuery builds safe regex for email and exact lowercase for username', () => {
  assert.deepEqual(buildIdentifierQuery(''), null);
  assert.deepEqual(buildIdentifierQuery('User+Tag@Example.COM'), {
    email: { $regex: '^user\\+tag@example\\.com$', $options: 'i' },
  });
  assert.deepEqual(buildIdentifierQuery('  Rahul_Store  '), {
    username: 'rahul_store',
  });
});

test('maskEmailAddress masks local part cleanly', () => {
  assert.equal(maskEmailAddress('sonukumar@gmail.com'), 'so******@gmail.com');
  assert.equal(maskEmailAddress('ab@gmail.com'), 'ab**@gmail.com');
  assert.equal(maskEmailAddress(''), '');
});
