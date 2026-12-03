// Verifies a Firebase Authentication ID token without the Admin SDK (no service
// account credential needed) by checking its signature against Firebase's public
// JWKS and validating the standard issuer/audience/expiry claims.
const { createRemoteJWKSet, jwtVerify } = require('jose');

const PROJECT_ID = 'mango-dashboard-ae415';
const JWKS_URL = 'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com';

let jwks;
function getJwks() {
  if (!jwks) jwks = createRemoteJWKSet(new URL(JWKS_URL));
  return jwks;
}

// authHeader is the raw "Authorization" header value, e.g. "Bearer <idToken>".
// Returns the token payload (uid is in payload.sub) or throws.
async function verifyFirebaseToken(authHeader) {
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    throw new Error('Missing or malformed Authorization header');
  }
  const token = authHeader.slice('Bearer '.length).trim();
  if (!token) throw new Error('Missing ID token');

  const { payload } = await jwtVerify(token, getJwks(), {
    issuer: `https://securetoken.google.com/${PROJECT_ID}`,
    audience: PROJECT_ID,
  });
  if (!payload.sub) throw new Error('Token missing subject claim');
  return payload;
}

module.exports = { verifyFirebaseToken };
