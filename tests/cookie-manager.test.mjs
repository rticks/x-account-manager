import test from 'node:test';
import assert from 'node:assert/strict';

import { applyAccountCookies } from '../src/lib/cookie-manager.js';

function createChromeCookieMock({
  initialCookies = [],
  failAuthSet = false,
} = {}) {
  let activeCookies = initialCookies.map((c) => ({ ...c }));
  let getAllCalls = 0;
  let maxInFlightSets = 0;
  let currentInFlightSets = 0;

  globalThis.chrome = {
    cookies: {
      async getAll({ domain, partitionKey }) {
        // Count once per getAllXCookies logical batch when querying x.com unpartitioned
        if (domain === 'x.com' && !partitionKey) {
          getAllCalls += 1;
        }
        return activeCookies
          .filter((c) => {
            const clean = String(c.domain || '').replace(/^\./, '');
            return clean === domain || clean.endsWith(`.${domain}`);
          })
          .map((c) => ({ ...c }));
      },
      async remove({ url, name }) {
        const host = new URL(url).hostname;
        const before = activeCookies.length;
        activeCookies = activeCookies.filter(
          (c) => !(c.name === name && String(c.domain || '').replace(/^\./, '') === host)
        );
        return activeCookies.length < before ? { url, name } : null;
      },
      async set(details) {
        currentInFlightSets += 1;
        if (currentInFlightSets > maxInFlightSets) {
          maxInFlightSets = currentInFlightSets;
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
        currentInFlightSets -= 1;

        if (failAuthSet && details.name === 'auth_token') {
          return null;
        }
        const host = details.domain || `.${new URL(details.url).hostname}`;
        const nextCookie = {
          name: details.name,
          value: details.value,
          domain: host,
          path: details.path || '/',
          secure: Boolean(details.secure),
          httpOnly: Boolean(details.httpOnly),
          sameSite: details.sameSite || 'lax',
          hostOnly: !details.domain,
          session: typeof details.expirationDate !== 'number',
          ...(typeof details.expirationDate === 'number'
            ? { expirationDate: details.expirationDate }
            : {}),
        };
        activeCookies = activeCookies.filter(
          (c) =>
            !(
              c.name === nextCookie.name &&
              c.domain === nextCookie.domain &&
              (c.path || '/') === nextCookie.path
            )
        );
        activeCookies.push(nextCookie);
        return nextCookie;
      },
    },
  };

  return {
    getStats: () => ({
      getAllCalls,
      maxInFlightSets,
      activeCookies: activeCookies.map((c) => ({ ...c })),
    }),
  };
}

test('applyAccountCookies reuses previousCookies, sets cookies in parallel, deduplicates, and returns verifiedCookies', async (t) => {
  const prevCookies = [
    {
      name: 'auth_token',
      value: 'old-tok',
      domain: '.x.com',
      path: '/',
      secure: true,
      httpOnly: true,
      sameSite: 'no_restriction',
      hostOnly: false,
      session: true,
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
      session: true,
    },
  ];

  const mock = createChromeCookieMock({ initialCookies: prevCookies });
  t.after(() => {
    delete globalThis.chrome;
  });

  const targetCookies = [
    {
      name: 'auth_token',
      value: 'stale-dup',
      domain: '.x.com',
      path: '/',
      secure: true,
      httpOnly: true,
      sameSite: 'no_restriction',
      hostOnly: false,
      session: true,
    },
    {
      name: 'auth_token',
      value: 'new-tok',
      domain: '.x.com',
      path: '/',
      secure: true,
      httpOnly: true,
      sameSite: 'no_restriction',
      hostOnly: false,
      session: true,
    },
    {
      name: 'twid',
      value: 'u%3D200',
      domain: '.x.com',
      path: '/',
      secure: true,
      httpOnly: false,
      sameSite: 'lax',
      hostOnly: false,
      session: true,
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

  const result = await applyAccountCookies(targetCookies, '0', { previousCookies: prevCookies });
  const stats = mock.getStats();

  // Only post-switch verification should call getAllXCookies when previousCookies was supplied
  assert.equal(stats.getAllCalls, 1);
  // Deduplicated targetCookies has 3 unique cookies and executes them in parallel
  assert.equal(result.applied, 3);
  assert.equal(result.failed, 0);
  assert.ok(stats.maxInFlightSets >= 2);
  assert.equal(
    result.verifiedCookies.find((c) => c.name === 'auth_token')?.value,
    'new-tok'
  );
  assert.equal(result.verifiedCookies.find((c) => c.name === 'twid')?.value, 'u%3D200');
});

test('applyAccountCookies rolls back to previousCookies when auth_token verification fails', async (t) => {
  const prevCookies = [
    {
      name: 'auth_token',
      value: 'prev-tok',
      domain: '.x.com',
      path: '/',
      secure: true,
      httpOnly: true,
      sameSite: 'no_restriction',
      hostOnly: false,
      session: true,
    },
  ];

  // Start with failAuthSet = true so switching fails, then inspect rollback behavior.
  const mock = createChromeCookieMock({ initialCookies: prevCookies, failAuthSet: true });
  t.after(() => {
    delete globalThis.chrome;
  });

  await assert.rejects(
    () =>
      applyAccountCookies(
        [
          {
            name: 'auth_token',
            value: 'broken-tok',
            domain: '.x.com',
            path: '/',
            secure: true,
            httpOnly: true,
            sameSite: 'no_restriction',
            hostOnly: false,
            session: true,
          },
          {
            name: 'lang',
            value: 'en',
            domain: 'x.com',
            path: '/',
            secure: true,
            httpOnly: false,
            sameSite: 'lax',
            hostOnly: true,
            session: true,
          },
        ],
        '0',
        { previousCookies: prevCookies }
      ),
    /auth_token Cookieの適用に失敗しました/
  );

  // Confirm failed target non-auth cookies were cleared before rollback
  const stats = mock.getStats();
  assert.equal(stats.activeCookies.some((c) => c.name === 'lang'), false);
});
