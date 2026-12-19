import { createServer } from "http";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  ListResourcesRequestSchema,
  ListPromptsRequestSchema,
  GetPromptRequestSchema,
  ReadResourceRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { tools } from "../tools/tools.js";
import { RESOURCES } from "../resources/resources.js";
import { PROMPTS } from "../prompts/prompts.js";
import { handleToolCall } from "../tools/toolHandlers.js";
import { handlePromptCall } from "../prompts/promptHandlers.js";
import { handleResourceCall } from "../resources/resourceHandlers.js";
import PostgSailClient from "../client/postgsail-client.js";
import { Logger } from "../utils/logger.js";
import {
  OAUTH_ENABLED,
  OAUTH_CLIENT_ID,
  MCP_BASE_URL,
  KEYCLOAK_OIDC_BASE,
  generateRandom,
  generateCodeVerifier,
  generateCodeChallenge,
  verifyPkce,
  buildKeycloakAuthUrl,
  storePendingState,
  consumePendingState,
  storePendingCode,
  consumePendingCode,
  exchangeCodeForKeycloakToken,
  exchangeKeycloakForPostgSail,
} from "../auth/oauthProvider.js";
import * as oauthTokenStore from "../auth/tokenStore.js";

const logger = new Logger("HttpServer");

const SERVER_NAME = "postgsail-server";
const SERVER_VERSION = "0.0.11";

const POSTGSAIL_API_URL = process.env.POSTGSAIL_API_URL || "http://localhost:3000/";
const pgsailClient = new PostgSailClient(POSTGSAIL_API_URL);

// Raw PostgSail JWT / API-key → cached PostgSailClient
const clientTokens = new Map<string, PostgSailClient>();

// Comma-separated list of allowed Origins for the /mcp endpoint.
// When set, requests with an Origin header not in the list are rejected with 403
// (DNS rebinding protection, required by MCP 2025-11-25).
// When unset, all origins are allowed (suitable for local dev / self-hosted).
const ALLOWED_ORIGINS: Set<string> | null = process.env.ALLOWED_ORIGINS
  ? new Set(process.env.ALLOWED_ORIGINS.split(",").map((o) => o.trim()))
  : null;

const SUPPORTED_PROTOCOL_VERSIONS = new Set(["2026-07-28", "2025-11-25", "2025-06-18", "2025-03-26"]);

function checkOrigin(req: any, res: any): boolean {
  const origin = req.headers["origin"];
  if (!origin || !ALLOWED_ORIGINS) return true; // absent or no allowlist → pass
  if (ALLOWED_ORIGINS.has(origin)) return true;
  logger.warn(`Blocked request from disallowed Origin: ${origin}`);
  res.writeHead(403, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ error: "Forbidden", error_description: "Origin not allowed" }));
  return false;
}

/**
 * Extract JWT token from Authorization header
 */
function extractToken(req: any): string | null {
  const authHeader = req.headers.authorization;
  if (!authHeader) {
    return null;
  }

  if (authHeader.startsWith("Bearer ")) {
    return authHeader.substring(7);
  }

  if (typeof authHeader === "string") {
    const parts = authHeader.split(" ");
    return parts.length > 1 ? parts[parts.length - 1].trim() : authHeader.trim();
  }

  return null;
}

/**
 * Authenticate and get or create a PostgSailClient for the token.
 * Checks OAuth sessions first, then falls back to raw PostgSail JWT/API-key.
 */
async function getClientForToken(token: string): Promise<PostgSailClient> {
  logger.debug("Authenticating token", { token: token.substring(0, 8) + "..." });

  // 1. OAuth session (token issued by this server's /token endpoint)
  const oauthSession = oauthTokenStore.get(token);
  if (oauthSession) {
    logger.debug("Returning OAuth session client");
    return oauthSession.postgsailClient;
  }

  // 2. Raw PostgSail JWT / API-key — cached
  if (clientTokens.has(token)) {
    logger.debug("Returning cached client for token");
    return clientTokens.get(token)!;
  }

  // 3. Raw PostgSail JWT / API-key — new, validate then cache
  const client = new PostgSailClient(POSTGSAIL_API_URL);
  client.setToken(token);

  try {
    await client.getVessel();
    logger.success("Token validation successful for new client");
    clientTokens.set(token, client);
    return client;
  } catch (error: any) {
    logger.error("Token validation failed", error);
    throw new Error(`Invalid PostgSail token: ${error.message}`);
  }
}

// Fetch and validate a Client ID Metadata Document (CIMD).
// When a client uses its own URL as client_id (MCP 2026-07-28, CIMD),
// the AS fetches the document and validates the client per
// draft-ietf-oauth-client-id-metadata-document-00.
async function fetchClientMetadata(clientId: string): Promise<{ redirect_uris: string[]; client_name?: string }> {
  let metaRes: Response;
  try {
    metaRes = await fetch(clientId, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(5000),
    });
  } catch (e: any) {
    throw new Error(`Failed to fetch CIMD from ${clientId}: ${e.message}`);
  }
  if (!metaRes.ok) {
    throw new Error(`CIMD fetch returned HTTP ${metaRes.status} from ${clientId}`);
  }
  let meta: any;
  try {
    meta = await metaRes.json();
  } catch {
    throw new Error(`CIMD at ${clientId} is not valid JSON`);
  }
  // RFC requirement: document's client_id MUST equal the URL exactly
  if (meta.client_id !== clientId) {
    throw new Error(`CIMD client_id mismatch: document says "${meta.client_id}", expected "${clientId}"`);
  }
  if (!Array.isArray(meta.redirect_uris) || meta.redirect_uris.length === 0) {
    throw new Error(`CIMD at ${clientId}: missing or empty redirect_uris`);
  }
  return { redirect_uris: meta.redirect_uris, client_name: meta.client_name };
}

/**
 * HTTP Server with Streamable transport support
 */
export async function startHttpServer() {
  const httpServer = createServer(async (req, res) => {
    // CORS — expose all MCP-relevant headers
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
    res.setHeader(
      "Access-Control-Allow-Headers",
      "Content-Type, Authorization, MCP-Protocol-Version, Mcp-Method, Mcp-Name"
    );
    res.setHeader("Access-Control-Expose-Headers", "MCP-Protocol-Version, Mcp-Method, Mcp-Name");

    if (req.method === "OPTIONS") {
      res.writeHead(200);
      res.end();
      return;
    }

    // Origin validation (DNS rebinding protection) — MCP 2025-11-25 §Streamable HTTP
    if (!checkOrigin(req, res)) return;

    const url = new URL(req.url || "/", `http://${req.headers.host}`);

    // Homepage - static HTML
    if (url.pathname === "/" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end(`<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="utf-8"/>
    <link rel="icon" href="/favicon.ico"/>
    <meta name="viewport" content="width=device-width,initial-scale=1"/>
    <meta name="theme-color" content="#000000"/>
    <meta name="description" content="PostgSail effortlessly logs your voyages, automatically capturing your trips, moorages, dockings and anchorages with no additional need to stop/start anything. Built for sailors, motorboats and commercial uses."/>
    <link rel="canonical" href="https://mcp.openplotter.cloud/"/>
    <meta property="og:type" content="website"/>
    <meta property="og:site_name" content="PostgSail MCP"/>
    <meta property="og:url" content="https://mcp.openplotter.cloud/"/>
    <meta property="og:title" content="PostgSail MCP Server - ask your boat a question"/>
    <meta property="og:description" content="Model Context Protocol server for PostgSail. Connect Claude, ChatGPT or Le Chat and query your own logbooks, moorages and live vessel status in plain language."/>
    <meta property="og:image:alt" content="PostgSail - the automatic logbook for your boat"/>
    <meta name="twitter:title" content="PostgSail MCP Server - ask your boat a question"/>
    <meta name="twitter:description" content="Connect an AI assistant to your own vessel data over MCP."/>    <meta property="og:image" content="https://postgsail.eu/social-card.png"/>
    <meta name="twitter:card" content="summary_large_image"/>
    <meta name="twitter:image" content="https://postgsail.eu/social-card.png"/>
  <title>PostgSail MCP Server</title>
  <style>
    body {
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif;
      max-width: 800px;
      margin: 50px auto;
      padding: 20px;
      line-height: 1.6;
      color: #333;
    }
    h1 {
      color: #2563eb;
      border-bottom: 2px solid #2563eb;
      padding-bottom: 10px;
    }
    code {
      background: #f3f4f6;
      padding: 2px 6px;
      border-radius: 3px;
      font-family: 'Courier New', monospace;
    }
    .endpoint {
      background: #f9fafb;
      border-left: 4px solid #2563eb;
      padding: 15px;
      margin: 20px 0;
    }
    .info {
      background: #eff6ff;
      border: 1px solid #bfdbfe;
      padding: 15px;
      border-radius: 5px;
      margin: 20px 0;
    }
    ul {
      margin: 10px 0;
    }
    li {
      margin: 5px 0;
    }
  </style>
</head>
<body>
  <h1>⛵ PostgSail MCP Server</h1>

  <p>This is a Model Context Protocol server providing access to PostgSail marine vessel data and APIs.</p>

  <div class="info">
    <strong>🚀 Server Info</strong>
    <ul>
      <li><strong>Name:</strong> postgsail-server</li>
      <li><strong>Version:</strong> 0.0.11</li>
      <li><strong>Protocol:</strong> MCP (Model Context Protocol)</li>
      <li><strong>Transport:</strong> HTTP with JSON-RPC 2.0</li>
    </ul>
  </div>

  <div class="endpoint">
    <h3>📡 Endpoints</h3>
    <ul>
      <li><code>POST /mcp</code> - Main MCP endpoint (JSON-RPC 2.0)</li>
      <li><code>GET /health</code> - Health check endpoint</li>
      <li><code>GET /</code> - This page</li>
      ${OAUTH_ENABLED ? `<li><code>GET /.well-known/oauth-authorization-server</code> - OAuth2 metadata</li>
      <li><code>GET /authorize</code> - OAuth2 authorization (redirects to Keycloak)</li>
      <li><code>GET /callback</code> - OAuth2 callback</li>
      <li><code>POST /token</code> - OAuth2 token endpoint</li>
      <li><code>POST /token/revoke</code> - OAuth2 token revocation</li>` : ""}
    </ul>
  </div>

  <div class="endpoint">
    <h3>🔧 Available Methods</h3>
    <ul>
      <li><strong>initialize</strong> - Initialize MCP connection</li>
      <li><strong>tools/list</strong> - List available tools</li>
      <li><strong>tools/call</strong> - Execute a tool (requires JWT authentication)</li>
      <li><strong>prompts/list</strong> - List available prompts</li>
      <li><strong>prompts/get</strong> - Get a specific prompt</li>
      <li><strong>resources/list</strong> - List available resources</li>
      <li><strong>resources/read</strong> - Read a specific resource</li>
    </ul>
  </div>

  <div class="info">
    <strong>🔐 Authentication</strong>
    <p>Tool execution requires a valid PostgSail JWT token or an OAuth2 access token.</p>
    <p><strong>JWT / API-key (self-hosted):</strong> <code>Authorization: Bearer YOUR_POSTGSAIL_JWT_TOKEN</code></p>
    ${OAUTH_ENABLED ? `<p><strong>OAuth2:</strong> Use the <a href="/authorize" style="color:#2563eb;">Authorization flow</a> to authenticate via Keycloak (supports Google, GitHub, passkey).</p>
    <p>OAuth2 metadata: <a href="/.well-known/oauth-authorization-server" style="color:#2563eb;">/.well-known/oauth-authorization-server</a></p>` : ""}
  </div>

  <div class="endpoint">
    <h3>📚 Example Request</h3>
    <pre><code>curl -X POST http://${req.headers.host}/mcp \\
  -H 'Content-Type: application/json' \\
  -H 'Authorization: Bearer YOUR_MCP_TOKEN' \\
  -d '{
    "jsonrpc": "2.0",
    "id": 1,
    "method": "tools/list",
    "params": {}
  }'</code></pre>
  </div>

  <p style="text-align: center; color: #6b7280; margin-top: 40px;">
    <a href="https://github.com/xbgmsharp/postgsail" target="_blank" style="color: #2563eb; text-decoration: none;">PostgSail on GitHub</a> | 
    <a href="https://docs.openplotter.cloud/mcp.html" target="_blank" style="color: #2563eb; text-decoration: none;">PostgSail MCP Documentation</a> | 
    <a href="https://www.npmjs.com/package/signalk-postgsail" target="_blank" style="color: #2563eb; text-decoration: none;">PostgSail Signal K plugin on NPM</a> | 
    <a href="https://modelcontextprotocol.io" target="_blank" style="color: #2563eb; text-decoration: none;">MCP Documentation</a>
  </p>
</body>
</html>`); // Your HTML content
      return;
    }

    // Health check endpoint
    if (url.pathname === "/health" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          status: "ok",
          name: "postgsail-server",
          version: SERVER_VERSION,
          transport: "http-streamable",
        })
      );
      return;
    }

    // -------------------------------------------------------------------------
    // OAuth2 Authorization Server endpoints (gated by OAUTH_ENABLED=true)
    // -------------------------------------------------------------------------

    // Build the canonical base URL for OAuth metadata documents.
    // Priority: MCP_BASE_URL env var → X-Forwarded-Proto + host → http + host.
    // X-Forwarded-Proto is set by Apache/nginx reverse proxies and lets us
    // advertise https:// even though Node only listens on plain HTTP internally.
    const getReqBase = () => {
      if (MCP_BASE_URL) return MCP_BASE_URL.replace(/\/$/, "");
      const proto = req.headers["x-forwarded-proto"] ?? "http";
      return `${proto}://${req.headers.host}`.replace(/\/$/, "");
    };

    // RFC 9728 — Protected Resource Metadata (root + path variant for /mcp endpoint)
    // MCP 2025-11-25: clients probe /.well-known/oauth-protected-resource/mcp first,
    // then fall back to /.well-known/oauth-protected-resource.
    if (
      (url.pathname === "/.well-known/oauth-protected-resource" ||
        url.pathname === "/.well-known/oauth-protected-resource/mcp") &&
      req.method === "GET"
    ) {
      if (!OAUTH_ENABLED) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Not found" }));
        return;
      }
      const reqBase = getReqBase();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        resource: reqBase,
        authorization_servers: [reqBase],
        scopes_supported: ["mcp"],
        bearer_methods_supported: ["header"],
      }));
      return;
    }

    // RFC 8414 — OAuth 2.0 Authorization Server Metadata
    // MCP 2025-11-25: issuer must exactly match the URL the client used (Host header).
    if (url.pathname === "/.well-known/oauth-authorization-server" && req.method === "GET") {
      if (!OAUTH_ENABLED) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Not found" }));
        return;
      }
      const reqBase = getReqBase();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        issuer: reqBase,
        authorization_endpoint: `${reqBase}/authorize`,
        token_endpoint: `${reqBase}/token`,
        revocation_endpoint: `${reqBase}/token/revoke`,
        grant_types_supported: ["authorization_code"],
        response_types_supported: ["code"],
        token_endpoint_auth_methods_supported: ["none"],
        code_challenge_methods_supported: ["S256"],
        scopes_supported: ["mcp"],
        registration_endpoint: `${reqBase}/register`,
        client_id_metadata_document_supported: false,
        authorization_response_iss_parameter_supported: true,
        resource_parameter_supported: true,
      }));
      return;
    }

    // OpenID Connect Discovery 1.0
    // MCP 2025-11-25: clients MUST try OIDC discovery after OAuth AS metadata.
    // Must include code_challenge_methods_supported for MCP compatibility.
    if (url.pathname === "/.well-known/openid-configuration" && req.method === "GET") {
      if (!OAUTH_ENABLED) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Not found" }));
        return;
      }
      const reqBase = getReqBase();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        issuer: reqBase,
        authorization_endpoint: `${reqBase}/authorize`,
        token_endpoint: `${reqBase}/token`,
        revocation_endpoint: `${reqBase}/token/revoke`,
        grant_types_supported: ["authorization_code"],
        response_types_supported: ["code"],
        token_endpoint_auth_methods_supported: ["none"],
        code_challenge_methods_supported: ["S256"],
        scopes_supported: ["mcp"],
        subject_types_supported: ["public"],
        registration_endpoint: `${reqBase}/register`,
        client_id_metadata_document_supported: false,
        authorization_response_iss_parameter_supported: true,
        resource_parameter_supported: true,
      }));
      return;
    }

    // RFC 7591 — Dynamic Client Registration
    // Minimal implementation: accept any public client, return a stable client_id.
    // PKCE (required) provides the actual security; we don't need to store/validate clients.
    if (url.pathname === "/register" && req.method === "POST") {
      if (!OAUTH_ENABLED) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Not found" }));
        return;
      }

      let regBody = "";
      req.on("data", (chunk) => { regBody += chunk.toString(); });
      req.on("end", () => {
        try {
          const meta = regBody ? JSON.parse(regBody) : {};
          const clientId = generateRandom(16);
          res.writeHead(201, { "Content-Type": "application/json" });
          res.end(JSON.stringify({
            client_id: clientId,
            client_id_issued_at: Math.floor(Date.now() / 1000),
            redirect_uris: meta.redirect_uris ?? [],
            grant_types: ["authorization_code"],
            response_types: ["code"],
            token_endpoint_auth_method: "none",
            ...(meta.client_name && { client_name: meta.client_name }),
            ...(meta.client_uri  && { client_uri:  meta.client_uri  }),
          }));
          logger.info(`← /register | issued client_id=${clientId}`);
        } catch {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_client_metadata" }));
        }
      });
      return;
    }

    // Authorization endpoint — MCP client starts the PKCE flow here
    if (url.pathname === "/authorize" && req.method === "GET") {
      if (!OAUTH_ENABLED) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Not found" }));
        return;
      }

      const responseType        = url.searchParams.get("response_type");
      const clientId            = url.searchParams.get("client_id") || "";
      const clientRedirectUri   = url.searchParams.get("redirect_uri");
      const clientState         = url.searchParams.get("state") || "";
      const clientCodeChallenge = url.searchParams.get("code_challenge");
      const codeChallengeMethod = url.searchParams.get("code_challenge_method");

      if (
        responseType !== "code" ||
        !clientRedirectUri ||
        !clientCodeChallenge ||
        codeChallengeMethod !== "S256"
      ) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "invalid_request", error_description: "Missing or invalid PKCE parameters" }));
        return;
      }

      // Client ID Metadata Documents (CIMD, MCP 2026-07-28): when client_id is a URL,
      // fetch and validate the metadata document hosted by the client.
      // This is the preferred registration mechanism replacing DCR.
      const isUrlClientId = clientId.startsWith("http://") || clientId.startsWith("https://");
      if (isUrlClientId) {
        try {
          const cimd = await fetchClientMetadata(clientId);
          if (!cimd.redirect_uris.includes(clientRedirectUri)) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({
              error: "invalid_request",
              error_description: `redirect_uri "${clientRedirectUri}" not registered in client metadata`,
            }));
            return;
          }
          logger.info(`CIMD validated | client_id=${clientId.substring(0, 60)} name=${cimd.client_name ?? "unknown"}`);
        } catch (err: any) {
          logger.error("CIMD validation failed", err);
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_client", error_description: err.message }));
          return;
        }
      }

      // Generate our own PKCE pair for the Keycloak leg
      const keycloakState   = generateRandom(16);
      const ourCodeVerifier = generateCodeVerifier();
      const ourCodeChallenge = generateCodeChallenge(ourCodeVerifier);

      storePendingState(keycloakState, {
        clientRedirectUri,
        clientState,
        clientCodeChallenge,
        ourCodeVerifier,
      });

      const keycloakUrl = buildKeycloakAuthUrl(keycloakState, ourCodeChallenge);
      logger.info(`→ /authorize | redirecting to Keycloak | keycloakState=${keycloakState.substring(0, 8)}...`);
      res.writeHead(302, { Location: keycloakUrl });
      res.end();
      return;
    }

    // Callback endpoint — Keycloak redirects here after user authentication
    if (url.pathname === "/callback" && req.method === "GET") {
      if (!OAUTH_ENABLED) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Not found" }));
        return;
      }

      const kcCode  = url.searchParams.get("code");
      const kcState = url.searchParams.get("state");
      const kcError = url.searchParams.get("error");

      if (kcError) {
        logger.warn(`OAuth callback error from Keycloak: ${kcError}`);
        res.writeHead(400, { "Content-Type": "text/plain" });
        res.end(`OAuth error: ${kcError} — ${url.searchParams.get("error_description") ?? ""}`);
        return;
      }

      if (!kcCode || !kcState) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "invalid_request", error_description: "Missing code or state" }));
        return;
      }

      const pending = consumePendingState(kcState);
      if (!pending) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "invalid_state", error_description: "Unknown or expired OAuth state" }));
        return;
      }

      try {
        // Exchange Keycloak code → Keycloak tokens
        const kcTokens = await exchangeCodeForKeycloakToken(kcCode, pending.ourCodeVerifier);

        // Exchange Keycloak access_token → PostgSail JWT via rpc/oauth
        const postgsailToken = await exchangeKeycloakForPostgSail(kcTokens.access_token, POSTGSAIL_API_URL);

        // Issue an MCP authorization code the client will exchange at /token
        const mcpCode = generateRandom(32);
        storePendingCode(mcpCode, {
          postgsailToken,
          keycloakRefreshToken: kcTokens.refresh_token,
          clientCodeChallenge: pending.clientCodeChallenge,
        });

        // Redirect back to the MCP client with iss (RFC 9207, MCP 2026-07-28)
        const reqBase = getReqBase();
        const redirectParams = new URLSearchParams({ code: mcpCode, iss: reqBase });
        if (pending.clientState) redirectParams.set("state", pending.clientState);
        logger.success(`← /callback | issued MCP auth code | redirecting to client`);
        res.writeHead(302, { Location: `${pending.clientRedirectUri}?${redirectParams}` });
        res.end();
      } catch (err: any) {
        logger.error("OAuth callback failed", err);
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "server_error", error_description: err.message }));
      }
      return;
    }

    // Token endpoint — MCP client exchanges auth code for access token
    if (url.pathname === "/token" && req.method === "POST") {
      if (!OAUTH_ENABLED) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Not found" }));
        return;
      }

      let tokenBody = "";
      req.on("data", (chunk) => { tokenBody += chunk.toString(); });
      req.on("end", async () => {
        try {
          const contentType = req.headers["content-type"] || "";
          const params: Record<string, string> = contentType.includes("application/json")
            ? JSON.parse(tokenBody)
            : Object.fromEntries(new URLSearchParams(tokenBody));

          if (params.grant_type !== "authorization_code") {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "unsupported_grant_type" }));
            return;
          }

          const { code, code_verifier } = params;
          if (!code || !code_verifier) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "invalid_request", error_description: "Missing code or code_verifier" }));
            return;
          }

          const pending = consumePendingCode(code);
          if (!pending) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "invalid_grant", error_description: "Unknown or expired authorization code" }));
            return;
          }

          if (!verifyPkce(code_verifier, pending.clientCodeChallenge)) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "invalid_grant", error_description: "PKCE verification failed" }));
            return;
          }

          // Build and validate the PostgSail client
          const client = new PostgSailClient(POSTGSAIL_API_URL);
          client.setToken(pending.postgsailToken);
          await client.getVessel(); // validate

          // Issue the MCP access token (1 hour)
          const mcpAccessToken = generateRandom(32);
          const expiresIn = 3600;
          oauthTokenStore.set(mcpAccessToken, {
            postgsailClient: client,
            keycloakRefreshToken: pending.keycloakRefreshToken,
            expiresAt: Date.now() + expiresIn * 1000,
          });

          logger.success(`← /token | issued MCP access token`);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ access_token: mcpAccessToken, token_type: "bearer", expires_in: expiresIn }));
        } catch (err: any) {
          logger.error("Token endpoint error", err);
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "server_error", error_description: err.message }));
        }
      });
      return;
    }

    // Token revocation endpoint
    if (url.pathname === "/token/revoke" && req.method === "POST") {
      if (!OAUTH_ENABLED) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Not found" }));
        return;
      }

      let revokeBody = "";
      req.on("data", (chunk) => { revokeBody += chunk.toString(); });
      req.on("end", () => {
        const params = Object.fromEntries(new URLSearchParams(revokeBody));
        if (params.token) oauthTokenStore.del(params.token);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({}));
      });
      return;
    }

    // -------------------------------------------------------------------------
    // MCP endpoint - handles JSON-RPC over HTTP
    // -------------------------------------------------------------------------

    // GET /mcp — server does not support SSE streams; return 405 as required by spec
    if (url.pathname === "/mcp" && req.method === "GET") {
      res.writeHead(405, { "Content-Type": "application/json", Allow: "POST" });
      res.end(JSON.stringify({ error: "Method Not Allowed", error_description: "This server does not support GET SSE streams on /mcp" }));
      return;
    }

    // DELETE /mcp — session termination (MCP 2025-11-25 session management)
    if (url.pathname === "/mcp" && req.method === "DELETE") {
      res.writeHead(405, { "Content-Type": "application/json", Allow: "POST" });
      res.end(JSON.stringify({ error: "Method Not Allowed", error_description: "Session termination not supported" }));
      return;
    }

    // MCP endpoint - handles JSON-RPC over HTTP
    if (url.pathname === "/mcp" && req.method === "POST") {
      let body = "";

      req.on("data", (chunk) => {
        body += chunk.toString();
      });

      req.on("end", async () => {
        try {
          const request = JSON.parse(body);
          const { jsonrpc, id, method, params } = request;

          if (!method) {
            throw new Error("Method is required");
          }

          // MCP-Protocol-Version validation (MCP 2026-07-28).
          // Header is required; treat absent as "2025-03-26" for backward compatibility
          // with clients that predate the header requirement (versions before 2025-06-18).
          const mcpVersion = (req.headers["mcp-protocol-version"] as string) || "2025-03-26";
          if (!SUPPORTED_PROTOCOL_VERSIONS.has(mcpVersion)) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({
              jsonrpc: "2.0",
              id,
              error: {
                code: -32022,
                message: `UnsupportedProtocolVersion: "${mcpVersion}". Supported: ${[...SUPPORTED_PROTOCOL_VERSIONS].join(", ")}`,
                data: { supported: [...SUPPORTED_PROTOCOL_VERSIONS] },
              },
            }));
            return;
          }

          // Mcp-Method header validation (MCP 2026-07-28): when present, MUST match body method.
          const mcpMethodHeader = req.headers["mcp-method"] as string | undefined;
          if (mcpMethodHeader && mcpMethodHeader !== method) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({
              jsonrpc: "2.0",
              id,
              error: {
                code: -32020,
                message: `HeaderMismatch: Mcp-Method "${mcpMethodHeader}" does not match body method "${method}"`,
              },
            }));
            return;
          }

          const requestStart = Date.now();
          const toolName = method === "tools/call" ? params?.name : undefined;
          const clientIp = (req.headers["x-forwarded-for"] as string)?.split(",")[0].trim() ?? req.socket.remoteAddress ?? "unknown";
          const userAgent = req.headers["user-agent"] ?? "unknown";
          logger.info(`→ ${method}${toolName ? ` [${toolName}]` : ""} | ip=${clientIp} agent=${userAgent}`);

          let activeClient = pgsailClient;

          if (method === "tools/call") {
            const clientToken = extractToken(req);

            if (!clientToken) {
              logger.warn(`tools/call [${toolName}] rejected — no token provided | ip=${clientIp}`);

              if (OAUTH_ENABLED) {
                // OAuth mode: return HTTP 401 with WWW-Authenticate per MCP 2025-11-25.
                // resource_metadata points to RFC 9728 discovery doc; scope hints the client.
                const reqBase = getReqBase();
                res.writeHead(401, {
                  "Content-Type": "application/json",
                  "WWW-Authenticate": `Bearer resource_metadata="${reqBase}/.well-known/oauth-protected-resource", scope="mcp"`,
                });
                res.end(JSON.stringify({
                  jsonrpc: "2.0",
                  id,
                  error: { code: -32020, message: "Authentication required. Authenticate via OAuth2." },
                }));
              } else {
                // Self-hosted mode: return 200 with a descriptive tool error so non-OAuth
                // MCP clients (which treat HTTP 401 as a fatal transport error) show a readable message.
                res.writeHead(200, { "Content-Type": "application/json" });
                res.end(JSON.stringify({
                  jsonrpc: "2.0",
                  id,
                  result: {
                    content: [{ type: "text", text: "Authentication required. Provide a PostgSail JWT token in the Authorization header." }],
                    isError: true,
                  },
                }));
              }
              return;
            }

            try {
              activeClient = await getClientForToken(clientToken);
            } catch (error: any) {
              logger.warn(`tools/call [${toolName}] rejected — invalid token | ip=${clientIp}`, error);
              // If you send HTTP 401, the MCP client/Inspector treats it as a transport error and never reads the JSON-RPC body.
              res.writeHead(200, { "Content-Type": "application/json" });
              res.end(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id,
                  result: {
                    content: [
                      {
                        type: "text",
                        text: `HTTP 401 Invalid or expired token: ${error.message}`,
                      }
                    ],
                    isError: true
                  }
                })
              );
              /* this is protocol error
              res.end(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id,
                  error: {
                    code: -32001,
                    message: `Invalid or expired token: ${error.message}`,
                  },
                })
              );
              */
              return;
            }
          }

          let result;

          switch (method) {
            case "initialize":
              // Echo the client's requested version if we support it (version negotiation).
              // Legacy clients (2025-11-25) expect their version reflected back.
              // 2026-07-28 clients use server/discover and don't send initialize.
              result = {
                protocolVersion: (params?.protocolVersion && SUPPORTED_PROTOCOL_VERSIONS.has(params.protocolVersion))
                  ? params.protocolVersion
                  : "2026-07-28",
                capabilities: {
                  prompts: { listChanged: false },
                  resources: { subscribe: false, listChanged: false },
                  tools: { listChanged: false },
                  extensions: {},
                },
                serverInfo: { name: SERVER_NAME, version: SERVER_VERSION, description: "PostgSail MCP Server — marine vessel data for AI agents" },
              };
              if (params?.clientInfo) {
                logger.info(`client: ${params.clientInfo.name} ${params.clientInfo.version ?? ""}`.trim());
              }
              if (params?.protocolVersion) {
                logger.debug(`protocol: ${params.protocolVersion}`);
              }
              break;
            case "notifications/initialized":
              res.writeHead(202);
              res.end();
              return;
            case "ping":
              result = {};
              break;
            case "tools/list":
              result = { tools, ttlMs: 300000, cacheScope: "public" };
              break;
            case "tools/call":
              result = await handleToolCall(params, activeClient);
              break;
            case "resources/templates/list":
              result = { resourceTemplates: [], ttlMs: 300000, cacheScope: "public" };
              break;
            case "resources/list":
              result = { resources: RESOURCES, ttlMs: 300000, cacheScope: "public" };
              break;
            case "resources/read":
              result = await handleResourceCall({ method: "resources/read", params });
              break;
            case "prompts/list":
              result = { prompts: Object.values(PROMPTS), ttlMs: 300000, cacheScope: "public" };
              break;
            case "prompts/get":
              result = await handlePromptCall({ method: "prompts/get", params });
              break;
            case "server/discover":
              // MCP 2026-07-28: MUST implement; advertises all supported versions + capabilities.
              // Clients MAY call before any other request for version selection.
              result = {
                supportedVersions: ["2026-07-28", "2025-11-25", "2025-06-18", "2025-03-26"],
                capabilities: {
                  prompts: { listChanged: false },
                  resources: { subscribe: false, listChanged: false },
                  tools: { listChanged: false },
                  extensions: {},
                },
                serverInfo: { name: SERVER_NAME, version: SERVER_VERSION, description: "PostgSail MCP Server — marine vessel data for AI agents" },
                ttlMs: 3600000,
                cacheScope: "public",
              };
              break;
            // subscriptions/listen (MCP 2026-07-28): long-lived SSE notification stream.
            // We don't push change notifications, so immediately acknowledge with no subscriptions.
            case "subscriptions/listen":
              result = { acknowledged: [] };
              break;
            // Handle all notifications silently
            case "notifications/cancelled":
            case "notifications/progress":
            case "notifications/message":
              // MCP 2025-11-25: notifications/responses must return 202 Accepted with no body
              res.writeHead(202);
              res.end();
              return;
            default:
              // Return a proper JSON-RPC method-not-found error instead of throwing,
              // so unknown future methods don't crash the request handler.
              res.writeHead(200, { "Content-Type": "application/json" });
              res.end(JSON.stringify({
                jsonrpc: "2.0",
                id,
                error: { code: -32601, message: `Method not found: ${method}` },
              }));
              return;
          }

          const elapsed = Date.now() - requestStart;
          logger.success(`← ${method}${toolName ? ` [${toolName}]` : ""} (${elapsed}ms)`);
          res.writeHead(200, { "Content-Type": "application/json" });
          // resultType: "complete" required by MCP 2026-07-28; older clients ignore unknown fields.
          // _meta["io.modelcontextprotocol/serverInfo"] is how Modern-era clients identify the server
          // (Legacy clients read serverInfo directly from the initialize result instead).
          res.end(JSON.stringify({
            jsonrpc: "2.0",
            id,
            result: {
              resultType: "complete",
              ...result,
              _meta: {
                "io.modelcontextprotocol/serverInfo": { name: SERVER_NAME, version: SERVER_VERSION },
              },
            },
          }));
        } catch (error: any) {
          logger.error("Request error", error);
          let requestId = null;
          try {
            const parsedRequest = JSON.parse(body);
            requestId = parsedRequest.id;
          } catch (e) {
            // Ignore parse errors in error handler
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: requestId,
              error: {
                code: -32603,
                message: error.message || "Internal error",
              },
            })
          );
        }
      });
      return;
    }

    // 404 for unknown routes
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Not found" }));
  });

  return httpServer;
}
