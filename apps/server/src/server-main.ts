/** The server itself; main.ts loads it so a broken update can be rolled back. */
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { buildServer, isLoopback, type AuthMode } from "./app.js";
import { Db, migrate } from "./db/db.js";
import { oidcFromEnv } from "./oidc.js";
import { restartProcess, serverRepoDir, stateDir } from "./update/restart.js";

/** The key machines pin at pairing: losing it means pairing every machine again. */
function signingKeyPem() {
  const file = resolve(process.env.AUTOPILOT_SIGNING_KEY_FILE ?? "data/signing-key.pem");
  if (!existsSync(file)) {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const { privateKey } = generateKeyPairSync("ed25519");
    writeFileSync(file, privateKey.export({ format: "pem", type: "pkcs8" }).toString(), { mode: 0o600 });
    console.log(`created the signing key at ${file} (back it up: machines trust only this key)`);
  }
  return readFileSync(file, "utf8");
}

/**
 * Encrypts the secrets kept in the database (the Claude subscription token).
 * Losing it means saving the token again.
 */
function secretKey() {
  const file = resolve(process.env.AUTOPILOT_SECRET_KEY_FILE ?? "data/secret.key");
  if (!existsSync(file)) {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, randomBytes(32).toString("base64") + "\n", { mode: 0o600 });
    console.log(`created the secret key at ${file} (back it up with the database: it decrypts the stored Claude token)`);
  }
  const key = Buffer.from(readFileSync(file, "utf8").trim(), "base64");
  if (key.length !== 32) throw new Error(`${file} must hold 32 bytes in base64`);
  return key;
}

/**
 * How people sign in, chosen when the server starts (AUTOPILOT_AUTH):
 * "oidc" (default when a provider is configured), "password" (default
 * without one) or "none" (no sign-in; only with HOST on localhost).
 */
function authFromEnv(value: string | undefined, hasOidc: boolean, host: string): AuthMode {
  const mode = (value?.trim().toLowerCase() || (hasOidc ? "oidc" : "password")) as AuthMode;
  if (!["oidc", "password", "none"].includes(mode)) {
    console.error(`AUTOPILOT_AUTH=${value}: use oidc, password or none.`);
    process.exit(1);
  }
  if (mode === "oidc" && !hasOidc) {
    console.error("AUTOPILOT_AUTH=oidc needs AUTOPILOT_OIDC_ISSUER and AUTOPILOT_OIDC_CLIENT_ID.");
    process.exit(1);
  }
  if (mode === "none" && !isLoopback(host)) {
    console.error(`AUTOPILOT_AUTH=none works only on localhost (HOST=${host}): without sign-in, anyone who reaches the server administers it.`);
    process.exit(1);
  }
  if (mode === "none") console.warn("Sign-in is off (AUTOPILOT_AUTH=none): anyone on this machine administers the server.");
  if (mode === "password") console.log("Sign-in with e-mail and password (AUTOPILOT_AUTH=password).");
  return mode;
}

export async function start() {
  const port = Number(process.env.PORT ?? 8787);
  const host = process.env.HOST ?? "127.0.0.1";
  const publicUrl = process.env.AUTOPILOT_PUBLIC_URL ?? `http://${host}:${port}`;
  const appUrl = process.env.DATABASE_URL;
  if (!appUrl) {
    console.error("DATABASE_URL (role autopilot_app) is required. See scripts/db-setup.sql.");
    process.exit(1);
  }
  if (process.env.DATABASE_OWNER_URL) await migrate(process.env.DATABASE_OWNER_URL);

  const signup = (process.env.AUTOPILOT_SIGNUP ?? "first-user") as "open" | "first-user" | "closed";
  const oidc = oidcFromEnv(process.env);
  const auth = authFromEnv(process.env.AUTOPILOT_AUTH, !!oidc, host);
  const db = Db.connect(appUrl);
  const { app } = await buildServer({
    db,
    publicUrl,
    signup,
    oidc,
    auth,
    logger: true,
    signingKeyPem: signingKeyPem(),
    secretKey: secretKey(),
    maxConcurrentSteps: Number(process.env.AUTOPILOT_MAX_STEPS ?? 4),
    logRetentionDays: Number(process.env.AUTOPILOT_LOG_RETENTION_DAYS ?? 90),
    updates: {
      repoDir: serverRepoDir(),
      remote: process.env.AUTOPILOT_UPDATE_REMOTE || "origin",
      branch: process.env.AUTOPILOT_UPDATE_BRANCH || undefined,
      stateDir: stateDir(),
      enabled: process.env.AUTOPILOT_UPDATES !== "off",
      // Looks for a new version once a day (default 24 hours) so the top bar and the bell can tell administrators; 0 turns it off.
      checkEveryMs: Number(process.env.AUTOPILOT_UPDATE_CHECK_HOURS ?? 24) * 3_600_000,
      restart: () => restartProcess(),
    },
  });
  await app.listen({ port, host });
  console.log(`Auto Pilot server on ${publicUrl}`);
}
