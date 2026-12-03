// Shared helper: loads the stored Xero token set from Netlify Blobs, refreshes
// it via the refresh_token grant if the access token has expired (Xero rotates
// the refresh token on every use, so the new one is always saved back), and
// returns a ready-to-use access token + tenantId for calling the Xero API.
const { getStore } = require('@netlify/blobs');

const TOKEN_STORE = 'xero-tokens';
const TOKEN_KEY = 'tokens';

function tokenStore() {
  return getStore({ name: TOKEN_STORE, consistency: 'strong' });
}

async function saveTokens(data) {
  await tokenStore().setJSON(TOKEN_KEY, data);
}

async function loadTokens() {
  return tokenStore().get(TOKEN_KEY, { type: 'json' });
}

async function getXeroClient() {
  const tokens = await loadTokens();
  if (!tokens) {
    const err = new Error('Xero is not connected yet. Go to Settings and click Connect Xero.');
    err.code = 'NOT_CONNECTED';
    throw err;
  }

  let { access_token, refresh_token, expires_at, tenantId, orgName } = tokens;

  // Refresh a little before actual expiry to avoid races with in-flight requests.
  if (Date.now() >= expires_at - 60000) {
    const resp = await fetch('https://identity.xero.com/connect/token', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Authorization: 'Basic ' + Buffer.from(`${process.env.XERO_CLIENT_ID}:${process.env.XERO_CLIENT_SECRET}`).toString('base64'),
      },
      body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token }),
    });
    const data = await resp.json();
    if (!resp.ok) {
      // A refresh_token can only be used once and expires after 60 days of inactivity —
      // if this fails the connection needs to be re-authorised from Settings.
      const err = new Error('Xero token refresh failed — please reconnect Xero in Settings.');
      err.code = 'REAUTH_REQUIRED';
      err.detail = data.error_description || data.error;
      throw err;
    }
    access_token = data.access_token;
    refresh_token = data.refresh_token;
    expires_at = Date.now() + data.expires_in * 1000;
    await saveTokens({ access_token, refresh_token, expires_at, tenantId, orgName });
  }

  return { accessToken: access_token, tenantId, orgName };
}

module.exports = { getXeroClient, saveTokens, loadTokens };
