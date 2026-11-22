import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_ROOT = path.resolve(import.meta.dirname, '..');
const CWS_SCOPE = 'https://www.googleapis.com/auth/chromewebstore';
const DEFAULT_TOKEN_URI = 'https://oauth2.googleapis.com/token';

function toBase64Url(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input, 'utf8');
  return buf.toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

/**
 * Creates an RS256 signed JWT assertion for a Google Service Account.
 * @param {{ client_email: string, private_key: string, token_uri?: string }} serviceAccount
 * @param {number} [nowSec]
 * @returns {string}
 */
export function createServiceAccountJwt(serviceAccount, nowSec = Math.floor(Date.now() / 1000)) {
  if (!serviceAccount?.client_email || !serviceAccount?.private_key) {
    throw new Error('CWS_SERVICE_ACCOUNT_KEY must contain client_email and private_key');
  }

  const audience = serviceAccount.token_uri || DEFAULT_TOKEN_URI;
  const header = toBase64Url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = toBase64Url(
    JSON.stringify({
      iss: serviceAccount.client_email,
      scope: CWS_SCOPE,
      aud: audience,
      iat: nowSec,
      exp: nowSec + 3600,
    })
  );

  const signingInput = `${header}.${payload}`;
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(signingInput);
  signer.end();
  const signature = signer.sign(serviceAccount.private_key);

  return `${signingInput}.${toBase64Url(signature)}`;
}

/**
 * Resolves Chrome Web Store v2 API configuration and auth method from environment variables.
 * Prefers Service Account (`CWS_SERVICE_ACCOUNT_KEY`), falling back to OAuth2 Refresh Token.
 * @param {Record<string, string | undefined>} [env]
 */
export function resolveAuthConfig(env = process.env) {
  const publisherId = (env.CWS_PUBLISHER_ID || '').trim();
  const extensionId = (env.CWS_EXTENSION_ID || '').trim();

  if (!publisherId) {
    throw new Error('Missing required environment variable: CWS_PUBLISHER_ID');
  }
  if (!extensionId) {
    throw new Error('Missing required environment variable: CWS_EXTENSION_ID');
  }

  const serviceAccountRaw = (env.CWS_SERVICE_ACCOUNT_KEY || '').trim();
  if (serviceAccountRaw) {
    let parsed;
    try {
      parsed = JSON.parse(serviceAccountRaw);
    } catch {
      throw new Error('CWS_SERVICE_ACCOUNT_KEY is not valid JSON');
    }
    if (!parsed?.client_email || !parsed?.private_key) {
      throw new Error('CWS_SERVICE_ACCOUNT_KEY must include client_email and private_key');
    }
    return {
      mode: 'service_account',
      publisherId,
      extensionId,
      serviceAccount: parsed,
    };
  }

  const clientId = (env.CWS_CLIENT_ID || '').trim();
  const clientSecret = (env.CWS_CLIENT_SECRET || '').trim();
  const refreshToken = (env.CWS_REFRESH_TOKEN || '').trim();

  if (clientId && clientSecret && refreshToken) {
    return {
      mode: 'oauth2',
      publisherId,
      extensionId,
      clientId,
      clientSecret,
      refreshToken,
    };
  }

  throw new Error(
    'Missing Chrome Web Store credentials. Provide CWS_SERVICE_ACCOUNT_KEY (recommended) or CWS_CLIENT_ID + CWS_CLIENT_SECRET + CWS_REFRESH_TOKEN.'
  );
}

async function fetchAccessToken(authConfig) {
  if (authConfig.mode === 'service_account') {
    const tokenUri = authConfig.serviceAccount.token_uri || DEFAULT_TOKEN_URI;
    const assertion = createServiceAccountJwt(authConfig.serviceAccount);
    const body = new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion,
    });

    const resp = await fetch(tokenUri, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
    });
    const json = await resp.json().catch(() => ({}));
    if (!resp.ok || !json.access_token) {
      const desc = json.error_description || json.error || `HTTP ${resp.status}`;
      throw new Error(`Failed to obtain Service Account access token: ${desc}`);
    }
    return json.access_token;
  }

  const body = new URLSearchParams({
    client_id: authConfig.clientId,
    client_secret: authConfig.clientSecret,
    refresh_token: authConfig.refreshToken,
    grant_type: 'refresh_token',
  });
  const resp = await fetch(DEFAULT_TOKEN_URI, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  });
  const json = await resp.json().catch(() => ({}));
  if (!resp.ok || !json.access_token) {
    const desc = json.error_description || json.error || `HTTP ${resp.status}`;
    throw new Error(`Failed to refresh OAuth2 access token: ${desc}`);
  }
  return json.access_token;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function uploadZip(authConfig, accessToken, zipBuffer) {
  const { publisherId, extensionId } = authConfig;
  const url = `https://chromewebstore.googleapis.com/upload/v2/publishers/${encodeURIComponent(publisherId)}/items/${encodeURIComponent(extensionId)}:upload`;

  const resp = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/zip',
    },
    body: zipBuffer,
  });

  const json = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    const msg = json?.error?.message || `HTTP ${resp.status}`;
    throw new Error(`Chrome Web Store upload failed: ${msg}`);
  }

  let uploadState = json.uploadState;
  console.log(`Upload response: uploadState=${uploadState || 'UNKNOWN'}`);

  if (uploadState === 'IN_PROGRESS') {
    const statusUrl = `https://chromewebstore.googleapis.com/v2/publishers/${encodeURIComponent(publisherId)}/items/${encodeURIComponent(extensionId)}:fetchStatus`;
    for (let attempt = 1; attempt <= 20; attempt += 1) {
      await sleep(3000);
      const statusResp = await fetch(statusUrl, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      const statusJson = await statusResp.json().catch(() => ({}));
      if (!statusResp.ok) {
        const msg = statusJson?.error?.message || `HTTP ${statusResp.status}`;
        throw new Error(`Failed to fetch upload status: ${msg}`);
      }
      uploadState = statusJson.lastAsyncUploadState;
      console.log(`Poll ${attempt}/20: lastAsyncUploadState=${uploadState}`);
      if (uploadState === 'SUCCEEDED') break;
      if (uploadState === 'FAILED') {
        throw new Error('Async package upload failed on Chrome Web Store');
      }
    }
    if (uploadState !== 'SUCCEEDED') {
      throw new Error(`Timed out waiting for Chrome Web Store upload (lastState=${uploadState})`);
    }
  } else if (uploadState && uploadState !== 'SUCCEEDED') {
    throw new Error(`Unexpected Chrome Web Store uploadState: ${uploadState}`);
  }

  return json;
}

async function publishItem(authConfig, accessToken, publishType) {
  const { publisherId, extensionId } = authConfig;
  const url = `https://chromewebstore.googleapis.com/v2/publishers/${encodeURIComponent(publisherId)}/items/${encodeURIComponent(extensionId)}:publish`;

  const resp = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ publishType }),
  });

  const json = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    const msg = json?.error?.message || `HTTP ${resp.status}`;
    throw new Error(`Chrome Web Store publish failed: ${msg}`);
  }

  return json;
}

function resolveZipPath(argv) {
  const fileIdx = argv.indexOf('--file');
  if (fileIdx >= 0 && argv[fileIdx + 1]) {
    return path.resolve(argv[fileIdx + 1]);
  }
  const manifest = JSON.parse(fs.readFileSync(path.join(DEFAULT_ROOT, 'manifest.json'), 'utf8'));
  return path.join(DEFAULT_ROOT, 'dist', `x-account-manager-v${manifest.version}.zip`);
}

async function main() {
  const argv = process.argv.slice(2);
  const noPublish = argv.includes('--no-publish') || process.env.CWS_PUBLISH === 'false';
  const publishType = process.env.CWS_PUBLISH_TYPE || 'DEFAULT_PUBLISH';

  const zipPath = resolveZipPath(argv);
  if (!fs.existsSync(zipPath)) {
    throw new Error(`ZIP archive not found at ${zipPath}. Run "npm run package" first.`);
  }

  const authConfig = resolveAuthConfig(process.env);
  console.log(`Authenticating with Chrome Web Store API v2 (${authConfig.mode})...`);
  const accessToken = await fetchAccessToken(authConfig);

  const zipBuffer = fs.readFileSync(zipPath);
  console.log(`Uploading ${path.basename(zipPath)} (${zipBuffer.length} bytes)...`);
  await uploadZip(authConfig, accessToken, zipBuffer);

  if (noPublish) {
    console.log('Upload succeeded (draft only; publish skipped).');
    return;
  }

  console.log(`Submitting for review (publishType=${publishType})...`);
  const publishResult = await publishItem(authConfig, accessToken, publishType);
  console.log(`Publish state: ${publishResult.state || 'SUBMITTED'}`);
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
