import { createHash, randomBytes } from "crypto";

export const OAUTH_ENABLED = process.env.OAUTH_ENABLED === "true";

const KEYCLOAK_URL = process.env.KEYCLOAK_URL || "http://localhost";
const KEYCLOAK_REALM = process.env.KEYCLOAK_REALM || "my-realm";
export const OAUTH_CLIENT_ID = process.env.OAUTH_CLIENT_ID || "";
const OAUTH_CLIENT_SECRET = process.env.OAUTH_CLIENT_SECRET || "";
export const MCP_BASE_URL = (process.env.MCP_BASE_URL || "http://localhost:3001").replace(/\/$/, "");

export const KEYCLOAK_OIDC_BASE = `${KEYCLOAK_URL}/realms/${KEYCLOAK_REALM}/protocol/openid-connect`;

// --- PKCE helpers ---

export function generateRandom(byteLength = 32): string {
  return randomBytes(byteLength).toString("hex");
}

export function generateCodeVerifier(): string {
  return randomBytes(32).toString("base64url");
}

export function generateCodeChallenge(verifier: string): string {
  return createHash("sha256").update(verifier).digest("base64url");
}

export function verifyPkce(codeVerifier: string, storedChallenge: string): boolean {
  return generateCodeChallenge(codeVerifier) === storedChallenge;
}

// --- Pending state store (Keycloak state → MCP client params) ---
// Keycloak redirects back with this state; we look up what the MCP client originally sent.

type PendingState = {
  clientRedirectUri: string;
  clientState: string;
  clientCodeChallenge: string;
  ourCodeVerifier: string; // used to exchange the Keycloak code
  expiresAt: number;
};

const pendingStates = new Map<string, PendingState>();

export function storePendingState(
  keycloakState: string,
  entry: Omit<PendingState, "expiresAt">
): void {
  pendingStates.set(keycloakState, { ...entry, expiresAt: Date.now() + 10 * 60 * 1000 });
}

export function consumePendingState(keycloakState: string): PendingState | null {
  const s = pendingStates.get(keycloakState);
  pendingStates.delete(keycloakState);
  return s && s.expiresAt > Date.now() ? s : null;
}

// --- Auth code store (MCP auth code → PostgSail token + client PKCE params) ---

type PendingCode = {
  postgsailToken: string;
  keycloakRefreshToken: string;
  clientCodeChallenge: string;
  expiresAt: number;
};

const pendingCodes = new Map<string, PendingCode>();

export function storePendingCode(
  code: string,
  entry: Omit<PendingCode, "expiresAt">
): void {
  pendingCodes.set(code, { ...entry, expiresAt: Date.now() + 10 * 60 * 1000 });
}

export function consumePendingCode(code: string): PendingCode | null {
  const c = pendingCodes.get(code);
  pendingCodes.delete(code);
  return c && c.expiresAt > Date.now() ? c : null;
}

// --- URL builder ---

export function buildKeycloakAuthUrl(keycloakState: string, codeChallenge: string): string {
  const params = new URLSearchParams({
    response_type: "code",
    client_id: OAUTH_CLIENT_ID,
    redirect_uri: `${MCP_BASE_URL}/callback`,
    scope: "openid profile email",
    state: keycloakState,
    code_challenge: codeChallenge,
    code_challenge_method: "S256",
  });
  return `${KEYCLOAK_OIDC_BASE}/auth?${params}`;
}

// --- Keycloak token exchange ---

export async function exchangeCodeForKeycloakToken(
  code: string,
  codeVerifier: string
): Promise<{ access_token: string; refresh_token: string; expires_in: number }> {
  const params = new URLSearchParams({
    grant_type: "authorization_code",
    client_id: OAUTH_CLIENT_ID,
    client_secret: OAUTH_CLIENT_SECRET,
    code,
    redirect_uri: `${MCP_BASE_URL}/callback`,
    code_verifier: codeVerifier,
  });

  const res = await fetch(`${KEYCLOAK_OIDC_BASE}/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: params.toString(),
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Keycloak code exchange failed (${res.status}): ${text}`);
  }
  return res.json();
}

export async function refreshKeycloakToken(
  refreshToken: string
): Promise<{ access_token: string; refresh_token: string; expires_in: number }> {
  const params = new URLSearchParams({
    grant_type: "refresh_token",
    client_id: OAUTH_CLIENT_ID,
    client_secret: OAUTH_CLIENT_SECRET,
    refresh_token: refreshToken,
  });

  const res = await fetch(`${KEYCLOAK_OIDC_BASE}/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: params.toString(),
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Keycloak token refresh failed (${res.status}): ${text}`);
  }
  return res.json();
}

// --- PostgSail OAuth exchange ---
// Calls rpc/oauth with the Keycloak access_token in the Authorization header.
// PostgSail provisions/looks up the user and returns a PostgSail JWT.
// Falls back to using the Keycloak token directly if rpc/oauth returns an unexpected format
// (PostgREST accepts Keycloak JWTs natively).

export async function exchangeKeycloakForPostgSail(
  keycloakAccessToken: string,
  postgsailApiUrl: string
): Promise<string> {
  const base = postgsailApiUrl.endsWith("/") ? postgsailApiUrl : `${postgsailApiUrl}/`;
  const res = await fetch(`${base}rpc/oauth`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${keycloakAccessToken}`,
    },
    body: JSON.stringify({}),
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`PostgSail rpc/oauth failed (${res.status}): ${text}`);
  }

  // Read as text first — rpc/oauth may return an empty body when it just provisions
  // the user without issuing a separate token.  PostgREST accepts Keycloak JWTs
  // natively, so we fall back to using it directly in that case.
  const text = (await res.text()).trim();
  if (!text || text === "null") return keycloakAccessToken;

  try {
    const data = JSON.parse(text);
    if (typeof data === "string") return data;
    if (data?.token) return data.token;
    if (data?.jwt) return data.jwt;
  } catch {
    // Non-JSON body — fall through
  }
  return keycloakAccessToken;
}

// Periodic cleanup of expired in-flight states and codes
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of pendingStates.entries()) if (v.expiresAt < now) pendingStates.delete(k);
  for (const [k, v] of pendingCodes.entries()) if (v.expiresAt < now) pendingCodes.delete(k);
}, 5 * 60 * 1000);
