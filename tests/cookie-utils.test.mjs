import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildAccountCookiesFromAuthMulti,
  buildCookieUrl,
  dedupeCookies,
  extractAuthTokenValue,
  extractSessionMeta,
  filterCookiesForSave,
  isFirstPartyOrUnpartitioned,
  isPrimaryXDomain,
  isXDomain,
  parseAuthMulti,
  parseTwid,
  toRemoveDetails,
  toSetDetails,
} from '../src/lib/cookie-utils.js';

test('parseTwid handles URL-encoded, quoted, plain, and invalid values', () => {
  assert.equal(parseTwid('u%3D1234567890'), '1234567890');
  assert.equal(parseTwid('"u=987654321"'), '987654321');
  assert.equal(parseTwid('u=42'), '42');
  assert.equal(parseTwid('12345'), '12345');
  assert.equal(parseTwid(''), null);
  assert.equal(parseTwid('invalid'), null);
  assert.equal(parseTwid(null), null);
});

test('extractSessionMeta detects logged-in, logged-out, and auth_multi sessions', () => {
  const loggedIn = extractSessionMeta([
    { name: 'auth_token', value: 'token-abc', domain: '.x.com' },
    { name: 'ct0', value: 'csrf-xyz', domain: '.x.com' },
    { name: 'twid', value: 'u%3D11223344', domain: '.x.com' },
    { name: 'auth_multi', value: '1122:abc', domain: '.x.com' },
  ]);
  assert.deepEqual(loggedIn, {
    userId: '11223344',
    hasAuthToken: true,
    hasCt0: true,
    hasAuthMulti: true,
    cookieCount: 4,
    multiAccountUserIds: ['11223344', '1122'],
  });
  assert.equal(JSON.stringify(loggedIn).includes('token-abc'), false);
  assert.equal(JSON.stringify(loggedIn).includes(':abc'), false);

  const loggedOut = extractSessionMeta([
    { name: 'guest_id', value: 'v1%3A999', domain: '.x.com' },
  ]);
  assert.deepEqual(loggedOut, {
    userId: null,
    hasAuthToken: false,
    hasCt0: false,
    hasAuthMulti: false,
    cookieCount: 1,
    multiAccountUserIds: [],
  });
});

test('filterCookiesForSave drops expired cookies and respects excludeAuthMulti', () => {
  const nowSec = 1_700_000_000;
  const cookies = [
    {
      name: 'auth_token',
      value: 'valid-token',
      domain: '.x.com',
      path: '/',
      secure: true,
      httpOnly: true,
      sameSite: 'no_restriction',
      hostOnly: false,
      session: false,
      expirationDate: nowSec + 3600,
    },
    {
      name: 'auth_multi',
      value: '123:xyz',
      domain: '.x.com',
      path: '/',
      secure: true,
      httpOnly: true,
      sameSite: 'lax',
      hostOnly: false,
      session: false,
      expirationDate: nowSec + 3600,
    },
    {
      name: 'old_cookie',
      value: 'expired',
      domain: '.x.com',
      path: '/',
      secure: true,
      httpOnly: false,
      sameSite: 'lax',
      hostOnly: false,
      session: false,
      expirationDate: nowSec - 10,
    },
    {
      name: 'sess_cookie',
      value: 'keep-me',
      domain: 'x.com',
      path: '/',
      secure: true,
      httpOnly: false,
      sameSite: 'lax',
      hostOnly: true,
      session: true,
    },
  ];

  const excluded = filterCookiesForSave(cookies, { excludeAuthMulti: true, nowSec });
  assert.deepEqual(
    excluded.map((c) => c.name),
    ['auth_token', 'sess_cookie']
  );

  const included = filterCookiesForSave(cookies, { excludeAuthMulti: false, nowSec });
  assert.deepEqual(
    included.map((c) => c.name),
    ['auth_token', 'auth_multi', 'sess_cookie']
  );
});

test('dedupeCookies keeps non-empty values and deduplicates identical keys', () => {
  const deduped = dedupeCookies([
    { name: 'ct0', value: 'abc', domain: '.x.com', path: '/' },
    { name: 'ct0', value: '', domain: '.x.com', path: '/' },
    { name: 'auth_token', value: 't1', domain: '.x.com', path: '/' },
    { name: 'auth_token', value: 't2', domain: '.x.com', path: '/' },
  ]);

  assert.equal(deduped.length, 2);
  assert.equal(deduped.find((c) => c.name === 'ct0').value, 'abc');
  assert.equal(deduped.find((c) => c.name === 'auth_token').value, 't2');
});

test('toSetDetails handles hostOnly, __Host-, __Secure-, sameSite, and expiration rules', () => {
  const nowSec = 1_700_000_000;

  // hostOnly: true omits domain
  const hostOnlyDetails = toSetDetails(
    {
      name: 'lang',
      value: 'ja',
      domain: 'x.com',
      path: '/',
      secure: true,
      httpOnly: false,
      sameSite: 'lax',
      hostOnly: true,
      session: true,
    },
    '0',
    nowSec
  );
  assert.equal('domain' in hostOnlyDetails, false);
  assert.equal('expirationDate' in hostOnlyDetails, false);
  assert.equal(hostOnlyDetails.url, 'https://x.com/');
  assert.equal(hostOnlyDetails.sameSite, 'lax');

  // hostOnly: false keeps domain
  const domainDetails = toSetDetails(
    {
      name: 'auth_token',
      value: 'tok',
      domain: '.x.com',
      path: '/',
      secure: true,
      httpOnly: true,
      sameSite: 'no_restriction',
      hostOnly: false,
      session: false,
      expirationDate: nowSec + 5000,
    },
    '0',
    nowSec
  );
  assert.equal(domainDetails.domain, '.x.com');
  assert.equal(domainDetails.expirationDate, nowSec + 5000);
  assert.equal(domainDetails.url, 'https://x.com/');

  // __Host- prefix forces secure: true, path: '/', omits domain even if hostOnly was false
  const hostPrefixDetails = toSetDetails(
    {
      name: '__Host-next-auth',
      value: 'xyz',
      domain: '.x.com',
      path: '/sub',
      secure: false,
      httpOnly: true,
      sameSite: 'unspecified',
      hostOnly: false,
      session: true,
    },
    '0',
    nowSec
  );
  assert.equal(hostPrefixDetails.secure, true);
  assert.equal(hostPrefixDetails.path, '/');
  assert.equal('domain' in hostPrefixDetails, false);
  assert.equal('sameSite' in hostPrefixDetails, false);
  assert.equal(hostPrefixDetails.url, 'https://x.com/');

  // __Secure- prefix forces secure: true
  const securePrefixDetails = toSetDetails(
    {
      name: '__Secure-test',
      value: '1',
      domain: '.x.com',
      path: '/',
      secure: false,
      httpOnly: false,
      sameSite: 'strict',
      hostOnly: false,
      session: true,
    },
    '0',
    nowSec
  );
  assert.equal(securePrefixDetails.secure, true);
  assert.equal(securePrefixDetails.url, 'https://x.com/');

  // sameSite: no_restriction forces secure: true
  const noRestrictionDetails = toSetDetails(
    {
      name: 'cross_site',
      value: '1',
      domain: '.x.com',
      path: '/',
      secure: false,
      httpOnly: false,
      sameSite: 'no_restriction',
      hostOnly: false,
      session: true,
    },
    '0',
    nowSec
  );
  assert.equal(noRestrictionDetails.secure, true);
  assert.equal(noRestrictionDetails.sameSite, 'no_restriction');

  // Expired non-session cookie returns null
  const expired = toSetDetails(
    {
      name: 'expired',
      value: '0',
      domain: '.x.com',
      path: '/',
      secure: true,
      httpOnly: false,
      sameSite: 'lax',
      hostOnly: false,
      session: false,
      expirationDate: nowSec - 1,
    },
    '0',
    nowSec
  );
  assert.equal(expired, null);
});

test('buildCookieUrl and toRemoveDetails construct valid URLs', () => {
  const cookie = {
    name: 'ct0',
    value: 'val',
    domain: '.x.com',
    path: '/',
    secure: true,
  };
  assert.equal(buildCookieUrl(cookie), 'https://x.com/');
  assert.deepEqual(toRemoveDetails(cookie, '0'), {
    url: 'https://x.com/',
    name: 'ct0',
    storeId: '0',
  });
});

test('parseAuthMulti parses quoted, URL-encoded, plain, deduplicated, and malformed values', () => {
  assert.deepEqual(parseAuthMulti('"111:tokA|222:tokB|111:tokDuplicate"'), [
    { userId: '111', authToken: 'tokA' },
    { userId: '222', authToken: 'tokB' },
  ]);

  assert.deepEqual(parseAuthMulti('%22333%3Atok%3AC%7C444%3AtokD%22'), [
    { userId: '333', authToken: 'tok:C' },
    { userId: '444', authToken: 'tokD' },
  ]);

  assert.deepEqual(parseAuthMulti('555:tokE|badseg|notnum:tokF|666:|777:bad token'), [
    { userId: '555', authToken: 'tokE' },
  ]);

  assert.deepEqual(parseAuthMulti(''), []);
  assert.deepEqual(parseAuthMulti(null), []);
});

test('extractSessionMeta deduplicates active twid and auth_multi userIds without exposing tokens', () => {
  const meta = extractSessionMeta([
    { name: 'auth_token', value: 'active-secret', domain: '.x.com' },
    { name: 'twid', value: 'u%3D100', domain: '.x.com' },
    { name: 'auth_multi', value: '"100:active-secret|200:second-secret|300:third-secret"', domain: '.x.com' },
  ]);

  assert.deepEqual(meta.multiAccountUserIds, ['100', '200', '300']);
  const serialized = JSON.stringify(meta);
  assert.equal(serialized.includes('active-secret'), false);
  assert.equal(serialized.includes('second-secret'), false);
  assert.equal(serialized.includes('third-secret'), false);
});

test('buildAccountCookiesFromAuthMulti isolates tokens/twid, strips active cookies, and handles fallbacks', () => {
  const nowSec = 1_700_000_000;
  const baseCookies = [
    {
      name: 'auth_token',
      value: 'active-tok',
      domain: '.x.com',
      path: '/',
      secure: true,
      httpOnly: true,
      sameSite: 'no_restriction',
      hostOnly: false,
      session: false,
      expirationDate: nowSec + 10_000,
    },
    {
      name: 'twid',
      value: 'u%3D100',
      domain: '.x.com',
      path: '/',
      secure: true,
      httpOnly: false,
      sameSite: 'lax',
      hostOnly: false,
      session: false,
      expirationDate: nowSec + 10_000,
    },
    {
      name: 'ct0',
      value: 'active-csrf',
      domain: '.x.com',
      path: '/',
      secure: true,
      httpOnly: false,
      sameSite: 'lax',
      hostOnly: false,
      session: false,
      expirationDate: nowSec + 10_000,
    },
    {
      name: 'att',
      value: 'active-att',
      domain: '.x.com',
      path: '/',
      secure: true,
      httpOnly: true,
      sameSite: 'lax',
      hostOnly: false,
      session: false,
      expirationDate: nowSec + 10_000,
    },
    {
      name: 'auth_multi',
      value: '"200:sub-tok"',
      domain: '.x.com',
      path: '/',
      secure: true,
      httpOnly: true,
      sameSite: 'lax',
      hostOnly: false,
      session: false,
      expirationDate: nowSec + 10_000,
    },
    {
      name: 'kdt',
      value: 'device-kdt',
      domain: '.x.com',
      path: '/',
      secure: true,
      httpOnly: true,
      sameSite: 'lax',
      hostOnly: false,
      session: false,
      expirationDate: nowSec + 10_000,
    },
    {
      name: 'lang',
      value: 'ja',
      domain: 'x.com',
      path: '/',
      secure: true,
      httpOnly: false,
      sameSite: 'lax',
      hostOnly: true,
      session: true,
    },
  ];

  const built = buildAccountCookiesFromAuthMulti(
    baseCookies,
    { userId: '200', authToken: 'sub-tok' },
    { nowSec }
  );

  const names = built.map((c) => c.name);
  assert.equal(names.includes('ct0'), false);
  assert.equal(names.includes('att'), false);
  assert.equal(names.includes('auth_multi'), false);
  assert.equal(names.includes('kdt'), true);
  assert.equal(names.includes('lang'), true);

  const auth = built.find((c) => c.name === 'auth_token');
  const twid = built.find((c) => c.name === 'twid');
  assert.equal(auth.value, 'sub-tok');
  assert.equal(auth.domain, '.x.com');
  assert.equal(auth.httpOnly, true);
  assert.equal(twid.value, 'u%3D200');
  assert.equal(twid.httpOnly, false);

  // Fallback attributes when baseCookies has no auth_token or twid
  const fallbackBuilt = buildAccountCookiesFromAuthMulti(
    [{ name: 'lang', value: 'en', domain: 'x.com', path: '/', secure: true, hostOnly: true, session: true }],
    { userId: '300', authToken: 'fallback-tok' },
    { nowSec }
  );
  const fbAuth = fallbackBuilt.find((c) => c.name === 'auth_token');
  const fbTwid = fallbackBuilt.find((c) => c.name === 'twid');
  assert.equal(fbAuth.domain, '.x.com');
  assert.equal(fbAuth.secure, true);
  assert.equal(fbAuth.httpOnly, true);
  assert.equal(fbAuth.sameSite, 'no_restriction');
  assert.equal(fbAuth.expirationDate, Math.floor(nowSec + 365 * 24 * 60 * 60));
  assert.equal(fbTwid.domain, '.x.com');
  assert.equal(fbTwid.httpOnly, false);
  assert.equal(fbTwid.value, 'u%3D300');
});

test('isXDomain, isPrimaryXDomain, and isFirstPartyOrUnpartitioned strictly validate domains and partitionKey', () => {
  assert.equal(isXDomain('.x.com'), true);
  assert.equal(isXDomain('api.x.com'), true);
  assert.equal(isXDomain('.twitter.com'), true);
  assert.equal(isXDomain('box.com'), false);
  assert.equal(isXDomain('dropbox.com'), false);
  assert.equal(isXDomain('notx.com'), false);

  assert.equal(isPrimaryXDomain('.x.com'), true);
  assert.equal(isPrimaryXDomain('.twitter.com'), false);
  assert.equal(isPrimaryXDomain('dropbox.com'), false);

  assert.equal(isFirstPartyOrUnpartitioned({ name: 'a' }), true);
  assert.equal(
    isFirstPartyOrUnpartitioned({ name: 'a', partitionKey: { topLevelSite: 'https://x.com' } }),
    true
  );
  assert.equal(
    isFirstPartyOrUnpartitioned({
      name: 'a',
      partitionKey: { topLevelSite: 'https://x.com', hasCrossSiteAncestor: true },
    }),
    false
  );
  assert.equal(
    isFirstPartyOrUnpartitioned({ name: 'a', partitionKey: { topLevelSite: 'https://example.com' } }),
    false
  );
});

test('filterCookiesForSave rejects non-X domains and cross-site partitioned cookies', () => {
  const nowSec = 1_700_000_000;
  const saved = filterCookiesForSave(
    [
      { name: 'auth_token', value: 'ok', domain: '.x.com', path: '/', session: true },
      { name: 'bad_dom', value: 'no', domain: '.dropbox.com', path: '/', session: true },
      { name: 'other', value: 'no', domain: '.google.com', path: '/', session: true },
      {
        name: 'embed_ct0',
        value: 'cross-site',
        domain: '.x.com',
        path: '/',
        session: true,
        partitionKey: { topLevelSite: 'https://blog.example.com' },
      },
      {
        name: 'fp_part',
        value: 'keep',
        domain: '.x.com',
        path: '/',
        session: true,
        partitionKey: { topLevelSite: 'https://x.com' },
      },
    ],
    { nowSec }
  );

  assert.deepEqual(
    saved.map((c) => c.name),
    ['auth_token', 'fp_part']
  );
});

test('extractSessionMeta counts only filtered first-party X cookies and extractAuthTokenValue prefers x.com', () => {
  const mixed = [
    { name: 'auth_token', value: 'tw-token', domain: '.twitter.com' },
    { name: 'auth_token', value: 'x-token', domain: '.x.com' },
    { name: 'auth_token', value: 'other-site', domain: '.box.com' },
    {
      name: 'auth_token',
      value: 'cross-site-tok',
      domain: '.x.com',
      partitionKey: { topLevelSite: 'https://example.com' },
    },
    { name: 'SID', value: 'google-sid', domain: '.google.com' },
  ];

  const meta = extractSessionMeta(mixed);
  assert.equal(meta.hasAuthToken, true);
  assert.equal(meta.cookieCount, 2);
  assert.equal(extractAuthTokenValue(mixed), 'x-token');
  assert.equal(
    extractAuthTokenValue([{ name: 'auth_token', value: 'tw-only', domain: '.twitter.com' }]),
    'tw-only'
  );
  assert.equal(extractAuthTokenValue([{ name: 'ct0', value: 'csrf', domain: '.x.com' }]), '');
});
