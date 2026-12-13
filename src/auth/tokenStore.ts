import PostgSailClient from "../client/postgsail-client.js";

export type OAuthSession = {
  postgsailClient: PostgSailClient;
  keycloakRefreshToken: string;
  expiresAt: number;
};

const store = new Map<string, OAuthSession>();

export function get(token: string): OAuthSession | undefined {
  const s = store.get(token);
  if (!s) return undefined;
  if (s.expiresAt < Date.now()) { store.delete(token); return undefined; }
  return s;
}

export function set(token: string, session: OAuthSession): void {
  store.set(token, session);
}

export function del(token: string): void {
  store.delete(token);
}

setInterval(() => {
  const now = Date.now();
  for (const [t, s] of store.entries()) if (s.expiresAt < now) store.delete(t);
}, 5 * 60 * 1000);
