import { createHash, randomBytes } from "node:crypto";

export function newToken() {
  return randomBytes(32).toString("base64url");
}

export function hashToken(token: string) {
  return createHash("sha256").update(token).digest("base64url");
}

export const SESSION_TTL_MS = 14 * 24 * 3600 * 1000;
export const SESSION_COOKIE = "ap_session";
