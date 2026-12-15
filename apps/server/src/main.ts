import { buildServer } from "./app.js";
import { Db, migrate } from "./db/db.js";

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
const db = Db.connect(appUrl);
const { app } = await buildServer({ db, publicUrl, signup, logger: true });
await app.listen({ port, host });
console.log(`Auto Pilot server on ${publicUrl}`);
