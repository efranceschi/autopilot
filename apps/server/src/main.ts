import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { buildServer } from "./app.js";
import { Db, migrate } from "./db/db.js";
import { oidcFromEnv } from "./oidc.js";

const port = Number(process.env.PORT ?? 8787);
const host = process.env.HOST ?? "127.0.0.1";
const publicUrl = process.env.AUTOPILOT_PUBLIC_URL ?? `http://${host}:${port}`;
const appUrl = process.env.DATABASE_URL;
if (!appUrl) {
  console.error("DATABASE_URL (role autopilot_app) is required. See scripts/db-setup.sql.");
  process.exit(1);
}
if (process.env.DATABASE_OWNER_URL) await migrate(process.env.DATABASE_OWNER_URL);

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

const signup = (process.env.AUTOPILOT_SIGNUP ?? "first-user") as "open" | "first-user" | "closed";
const oidc = oidcFromEnv(process.env);
if (!oidc) console.warn("AUTOPILOT_OIDC_ISSUER/AUTOPILOT_OIDC_CLIENT_ID not set: no one new can get an account (OIDC is the only way in).");
const db = Db.connect(appUrl);
const { app } = await buildServer({
  db,
  publicUrl,
  signup,
  oidc,
  logger: true,
  signingKeyPem: signingKeyPem(),
  maxConcurrentSteps: Number(process.env.AUTOPILOT_MAX_STEPS ?? 4),
});
await app.listen({ port, host });
console.log(`Auto Pilot server on ${publicUrl}`);
