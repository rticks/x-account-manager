import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { buildExtensionZip } from '../scripts/package-zip.mjs';
import { createServiceAccountJwt, resolveAuthConfig } from '../scripts/publish-cws.mjs';

test('buildExtensionZip creates a valid archive with only runtime files and POSIX paths', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xam-zip-test-'));
  const outPath = path.join(tmpDir, 'test-ext.zip');

  try {
    const res = buildExtensionZip({ outPath });
    assert.ok(fs.existsSync(res.outPath));
    assert.ok(res.bytes > 100);

    // Must include runtime files
    assert.ok(res.files.includes('manifest.json'));
    assert.ok(res.files.includes('icons/icon128.png'));
    assert.ok(res.files.includes('src/background.js'));
    assert.ok(res.files.includes('src/popup.html'));

    // Must exclude non-runtime directories/files
    for (const file of res.files) {
      assert.equal(file.includes('\\'), false, `Unexpected backslash in ${file}`);
      assert.equal(file.startsWith('tests/'), false);
      assert.equal(file.startsWith('scripts/'), false);
      assert.equal(file.startsWith('store/'), false);
      assert.equal(file.startsWith('.github/'), false);
      assert.notEqual(file, 'package.json');
      assert.notEqual(file, 'README.md');
    }

    // Verify ZIP signature PK\x03\x04
    const buf = fs.readFileSync(res.outPath);
    assert.equal(buf.subarray(0, 4).toString('hex'), '504b0304');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('resolveAuthConfig prefers service account, supports OAuth2 fallback, and rejects missing secrets', () => {
  const saJson = JSON.stringify({
    client_email: 'cws@example.iam.gserviceaccount.com',
    private_key: '-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----\n',
  });

  const saConfig = resolveAuthConfig({
    CWS_PUBLISHER_ID: 'pub-123',
    CWS_EXTENSION_ID: 'ext-abc',
    CWS_SERVICE_ACCOUNT_KEY: saJson,
    CWS_CLIENT_ID: 'cid',
    CWS_CLIENT_SECRET: 'csec',
    CWS_REFRESH_TOKEN: 'rtok',
  });
  assert.equal(saConfig.mode, 'service_account');
  assert.equal(saConfig.publisherId, 'pub-123');
  assert.equal(saConfig.extensionId, 'ext-abc');

  const oauthConfig = resolveAuthConfig({
    CWS_PUBLISHER_ID: 'pub-123',
    CWS_EXTENSION_ID: 'ext-abc',
    CWS_CLIENT_ID: 'cid',
    CWS_CLIENT_SECRET: 'csec',
    CWS_REFRESH_TOKEN: 'rtok',
  });
  assert.equal(oauthConfig.mode, 'oauth2');
  assert.equal(oauthConfig.refreshToken, 'rtok');

  assert.throws(
    () => resolveAuthConfig({ CWS_PUBLISHER_ID: 'pub-123', CWS_EXTENSION_ID: 'ext-abc' }),
    /Missing Chrome Web Store credentials/
  );
  assert.throws(
    () => resolveAuthConfig({ CWS_EXTENSION_ID: 'ext-abc' }),
    /CWS_PUBLISHER_ID/
  );
});

test('createServiceAccountJwt produces a valid verifiable RS256 JWT', () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });

  const nowSec = 1_750_000_000;
  const jwt = createServiceAccountJwt(
    {
      client_email: 'cws-bot@demo.iam.gserviceaccount.com',
      private_key: privateKey,
    },
    nowSec
  );

  const parts = jwt.split('.');
  assert.equal(parts.length, 3);

  const header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
  const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  assert.equal(header.alg, 'RS256');
  assert.equal(payload.iss, 'cws-bot@demo.iam.gserviceaccount.com');
  assert.equal(payload.scope, 'https://www.googleapis.com/auth/chromewebstore');
  assert.equal(payload.iat, nowSec);
  assert.equal(payload.exp, nowSec + 3600);

  const verifier = crypto.createVerify('RSA-SHA256');
  verifier.update(`${parts[0]}.${parts[1]}`);
  verifier.end();
  assert.equal(verifier.verify(publicKey, Buffer.from(parts[2], 'base64url')), true);
});
