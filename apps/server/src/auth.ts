import { createHash, randomBytes, scrypt, timingSafeEqual } from "node:crypto";

export function newToken() {
  return randomBytes(32).toString("base64url");
}

export function hashToken(token: string) {
  return createHash("sha256").update(token).digest("base64url");
}

export const SESSION_TTL_MS = 14 * 24 * 3600 * 1000;
export const SESSION_COOKIE = "ap_session";

// ---- guests' passwords (scrypt) ----
const SCRYPT = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const KEY_LEN = 64;
export const PASSWORD_MIN = 10;
export const PASSWORD_MAX = 200;
/** How long a guest's invitation or new-password link is valid. */
export const PASSWORD_LINK_DAYS = 7;

function scryptAsync(password: string, salt: Buffer) {
  return new Promise<Buffer>((resolve, reject) =>
    scrypt(password.normalize("NFKC"), salt, KEY_LEN, SCRYPT, (e, k) => (e ? reject(e) : resolve(k))),
  );
}

export async function hashPassword(password: string) {
  const salt = randomBytes(16);
  const key = await scryptAsync(password, salt);
  return `scrypt$${salt.toString("base64url")}$${key.toString("base64url")}`;
}

const DUMMY_SALT = randomBytes(16);
/** Whether the password matches; without a usable hash it still takes the same time. */
export async function verifyPassword(password: string, stored: string | null | undefined) {
  const [kind, salt, key] = (stored ?? "").split("$");
  const expected = kind === "scrypt" && salt && key ? Buffer.from(key, "base64url") : null;
  const got = await scryptAsync(password, expected ? Buffer.from(salt!, "base64url") : DUMMY_SALT);
  return !!expected && expected.length === KEY_LEN && timingSafeEqual(got, expected);
}

/** Failed guest logins per e-mail: after `max` in the window, the next ones are refused until it passes. */
export class LoginThrottle {
  private readonly fails = new Map<string, number[]>();
  constructor(
    private readonly max = 5,
    private readonly windowMs = 15 * 60_000,
  ) {}
  private recent(key: string) {
    const now = Date.now();
    const list = (this.fails.get(key) ?? []).filter((t) => now - t < this.windowMs);
    if (list.length) this.fails.set(key, list);
    else this.fails.delete(key);
    return list;
  }
  blocked(key: string) {
    return this.recent(key).length >= this.max;
  }
  fail(key: string) {
    this.fails.set(key, [...this.recent(key), Date.now()]);
  }
  clear(key: string) {
    this.fails.delete(key);
  }
}
