import test from 'node:test';
import assert from 'node:assert/strict';

import {
  STORAGE_KEY,
  buildExportPayload,
  createDefaultState,
  deleteAccount,
  findMatchingAccount,
  loadState,
  mergeImportPayload,
  normalizeTags,
  sanitizeAvatarUrl,
  saveState,
  sortAccounts,
  toPublicAccount,
  updateAccountMeta,
  upsertAccount,
} from '../src/lib/storage.js';

function createMemoryStorage() {
  const store = new Map();
  return {
    async get(key) {
      return { [key]: store.get(key) };
    },
    async set(obj) {
      for (const [k, v] of Object.entries(obj)) {
        store.set(k, structuredClone(v));
      }
    },
    raw: store,
  };
}

function makeCookies(userId, token = 'secret-token') {
  return [
    {
      name: 'auth_token',
      value: token,
      domain: '.x.com',
      path: '/',
      secure: true,
      httpOnly: true,
      sameSite: 'no_restriction',
      hostOnly: false,
      session: false,
      expirationDate: 2_000_000_000,
    },
    {
      name: 'twid',
      value: `u%3D${userId}`,
      domain: '.x.com',
      path: '/',
      secure: true,
      httpOnly: false,
      sameSite: 'lax',
      hostOnly: false,
      session: false,
      expirationDate: 2_000_000_000,
    },
  ];
}

test('loadState and saveState roundtrip through injected storage area', async () => {
  const storage = createMemoryStorage();
  const initial = await loadState(storage);
  assert.equal(initial.schemaVersion, 1);
  assert.deepEqual(initial.accounts, []);

  const { state } = upsertAccount(initial, {
    userId: '1001',
    screenName: '@alice',
    displayName: 'Alice',
    avatarUrl: 'https://pbs.twimg.com/profile_images/alice.jpg',
    cookies: makeCookies('1001'),
    now: 1000,
  });

  await saveState(state, storage);
  assert.ok(storage.raw.has(STORAGE_KEY));

  const reloaded = await loadState(storage);
  assert.equal(reloaded.accounts.length, 1);
  assert.equal(reloaded.accounts[0].screenName, 'alice');
  assert.equal(reloaded.accounts[0].displayName, 'Alice');
});

test('upsertAccount preserves existing metadata on cookie-only refresh', () => {
  let state = createDefaultState();
  ({ state } = upsertAccount(state, {
    userId: '2002',
    screenName: 'bob',
    displayName: 'Bob Custom',
    avatarUrl: 'https://pbs.twimg.com/profile_images/bob.jpg',
    memo: 'Main sub',
    pinned: true,
    cookies: makeCookies('2002', 'token-v1'),
    now: 1000,
  }));

  const refreshed = upsertAccount(state, {
    userId: '2002',
    screenName: '',
    displayName: '',
    avatarUrl: '',
    cookies: makeCookies('2002', 'token-v2'),
    now: 2000,
  });

  assert.equal(refreshed.isNew, false);
  assert.equal(refreshed.state.accounts.length, 1);
  const acc = refreshed.account;
  assert.equal(acc.displayName, 'Bob Custom');
  assert.equal(acc.screenName, 'bob');
  assert.equal(acc.memo, 'Main sub');
  assert.equal(acc.pinned, true);
  assert.equal(acc.savedAt, 1000);
  assert.equal(acc.updatedAt, 2000);
  assert.equal(acc.cookies.find((c) => c.name === 'auth_token').value, 'token-v2');
});

test('sortAccounts orders pinned accounts first then lastUsedAt descending', () => {
  const sorted = sortAccounts([
    { id: '1', pinned: false, lastUsedAt: 500, savedAt: 100 },
    { id: '2', pinned: true, lastUsedAt: 200, savedAt: 100 },
    { id: '3', pinned: false, lastUsedAt: 900, savedAt: 100 },
    { id: '4', pinned: true, lastUsedAt: 800, savedAt: 100 },
  ]);

  assert.deepEqual(
    sorted.map((a) => a.id),
    ['4', '2', '3', '1']
  );
});

test('toPublicAccount strips raw cookie values', () => {
  const { account } = upsertAccount(createDefaultState(), {
    userId: '3003',
    screenName: 'carol',
    displayName: 'Carol',
    cookies: makeCookies('3003', 'super-secret-token'),
    now: 1234,
  });

  const pub = toPublicAccount(account);
  assert.equal('cookies' in pub, false);
  assert.equal(pub.hasAuthToken, true);
  assert.equal(pub.cookieCount, 2);
  assert.equal(JSON.stringify(pub).includes('super-secret-token'), false);
});

test('sanitizeAvatarUrl only permits https URLs', () => {
  assert.equal(
    sanitizeAvatarUrl('https://pbs.twimg.com/a.png'),
    'https://pbs.twimg.com/a.png'
  );
  assert.equal(sanitizeAvatarUrl('http://example.com/a.png'), '');
  assert.equal(sanitizeAvatarUrl('javascript:alert(1)'), '');
});

test('buildExportPayload and mergeImportPayload roundtrip and support raw cookie arrays', () => {
  let state = createDefaultState();
  ({ state } = upsertAccount(state, {
    userId: '1',
    screenName: 'acc1',
    displayName: 'Account 1',
    cookies: makeCookies('1', 'tok-1'),
    now: 1000,
  }));
  ({ state } = upsertAccount(state, {
    userId: '2',
    screenName: 'acc2',
    displayName: 'Account 2',
    cookies: makeCookies('2', 'tok-2'),
    now: 1100,
  }));

  const exported = buildExportPayload(state);
  assert.equal(exported.accounts.length, 2);

  // Import into a state that already has account 3
  let target = createDefaultState();
  ({ state: target } = upsertAccount(target, {
    userId: '3',
    screenName: 'acc3',
    displayName: 'Account 3',
    cookies: makeCookies('3', 'tok-3'),
    now: 1200,
  }));

  const merged = mergeImportPayload(target, exported, 2000);
  assert.equal(merged.importedCount, 2);
  assert.equal(merged.updatedCount, 0);
  assert.equal(merged.skippedCount, 0);
  assert.equal(merged.state.accounts.length, 3);

  // Import raw cookie array (like Cookie-Editor export) for account 4
  const rawMerge = mergeImportPayload(merged.state, makeCookies('4', 'tok-4'), 3000);
  assert.equal(rawMerge.importedCount, 1);
  assert.equal(rawMerge.state.accounts.length, 4);
  assert.ok(rawMerge.state.accounts.some((a) => a.userId === '4'));

  // Update metadata and delete
  const edited = updateAccountMeta(rawMerge.state, 'uid:4', {
    displayName: 'Account 4',
    memo: 'Imported from raw cookies',
  });
  assert.equal(edited.account.displayName, 'Account 4');

  const deleted = deleteAccount(edited.state, 'uid:4');
  assert.equal(deleted.deleted, true);
  assert.equal(deleted.state.accounts.length, 3);
});

test('normalizeTags, tags persistence, preserveLastUsedAt, closePopupOnSwitch, and domain filtering in mergeImportPayload', async () => {
  assert.deepEqual(normalizeTags(' #仕事, 開発、#仕事  情報収集 '), ['仕事', '開発', '情報収集']);
  assert.deepEqual(normalizeTags(['#Alpha', 'alpha', 'Beta']), ['Alpha', 'Beta']);

  const storage = createMemoryStorage();
  let state = await loadState(storage);
  assert.equal(state.settings.closePopupOnSwitch, true);
  state.settings.closePopupOnSwitch = false;
  await saveState(state, storage);
  const reloaded = await loadState(storage);
  assert.equal(reloaded.settings.closePopupOnSwitch, false);

  ({ state } = upsertAccount(createDefaultState(), {
    userId: '500',
    screenName: 'tagged',
    displayName: 'Tagged',
    tags: '仕事, 開発',
    cookies: makeCookies('500', 'tok-500'),
    now: 1000,
  }));
  assert.deepEqual(state.accounts[0].tags, ['仕事', '開発']);
  assert.deepEqual(toPublicAccount(state.accounts[0]).tags, ['仕事', '開発']);

  // preserveLastUsedAt keeps original lastUsedAt while updating cookies
  const refreshed = upsertAccount(state, {
    userId: '500',
    cookies: makeCookies('500', 'tok-500-v2'),
    now: 9000,
    preserveLastUsedAt: true,
  });
  assert.equal(refreshed.account.lastUsedAt, 1000);
  assert.equal(refreshed.account.updatedAt, 9000);
  assert.deepEqual(refreshed.account.tags, ['仕事', '開発']);

  const metaUpdated = updateAccountMeta(refreshed.state, 'uid:500', { tags: '#趣味, #サブ' }, 9500);
  assert.deepEqual(metaUpdated.account.tags, ['趣味', 'サブ']);

  const exported = buildExportPayload(metaUpdated.state);
  assert.deepEqual(exported.accounts[0].tags, ['趣味', 'サブ']);

  // Raw cookie import strips non-X domains (box.com, google.com)
  const mixedImport = mergeImportPayload(
    createDefaultState(),
    [
      ...makeCookies('600', 'tok-600'),
      { name: 'SID', value: 'evil', domain: '.google.com', path: '/', session: true },
      { name: 'box_sess', value: 'nope', domain: '.box.com', path: '/', session: true },
    ],
    2000
  );
  assert.equal(mixedImport.importedCount, 1);
  assert.deepEqual(
    mixedImport.state.accounts[0].cookies.map((c) => c.domain),
    ['.x.com', '.x.com']
  );
});

test('findMatchingAccount and upsertAccount backfill twid without creating duplicates for twid-less accounts', () => {
  const rawAuthOnly = [
    {
      name: 'auth_token',
      value: 'tok-no-twid',
      domain: '.x.com',
      path: '/',
      secure: true,
      httpOnly: true,
      sameSite: 'no_restriction',
      hostOnly: false,
      session: false,
      expirationDate: 2_000_000_000,
    },
  ];

  const initialMerge = mergeImportPayload(createDefaultState(), rawAuthOnly, 1000);
  assert.equal(initialMerge.importedCount, 1);
  assert.equal(initialMerge.state.accounts[0].userId, '');
  const savedId = initialMerge.state.accounts[0].id;

  const { state: editedState } = updateAccountMeta(
    initialMerge.state,
    savedId,
    { displayName: 'Custom Twidless', memo: 'Important', tags: '#work' },
    1500
  );

  // Match by fallback auth_token when twid is not yet present
  const foundByToken = findMatchingAccount(editedState.accounts, {
    userId: '',
    authToken: 'tok-no-twid',
  });
  assert.equal(foundByToken?.id, savedId);

  // After switching, X sets twid; findMatchingAccount matches even when userId is now known
  const foundAfterTwid = findMatchingAccount(editedState.accounts, {
    userId: '777',
    authToken: 'tok-no-twid',
  });
  assert.equal(foundAfterTwid?.id, savedId);

  // Saving session with twid backfills userId on existing record instead of duplicating
  const refreshed = upsertAccount(editedState, {
    userId: '777',
    screenName: 'seven',
    displayName: '',
    cookies: makeCookies('777', 'tok-no-twid'),
    now: 2000,
  });

  assert.equal(refreshed.isNew, false);
  assert.equal(refreshed.state.accounts.length, 1);
  assert.equal(refreshed.account.id, savedId);
  assert.equal(refreshed.account.userId, '777');
  assert.equal(refreshed.account.displayName, 'Custom Twidless');
  assert.equal(refreshed.account.memo, 'Important');
  assert.deepEqual(refreshed.account.tags, ['work']);
});
