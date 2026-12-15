import { randomBytes } from "node:crypto";
import { buildServer } from "./app.js";

const port = Number(process.env.PORT ?? 8787);
const host = process.env.HOST ?? "127.0.0.1";
const publicUrl = process.env.AUTOPILOT_PUBLIC_URL ?? `http://${host}:${port}`;
let adminToken = process.env.AUTOPILOT_ADMIN_TOKEN ?? "";
if (!adminToken) {
  adminToken = randomBytes(18).toString("base64url");
  console.log(`AUTOPILOT_ADMIN_TOKEN not set; generated one for this run: ${adminToken}`);
}

const { app } = await buildServer({ adminToken, publicUrl, logger: true });
await app.listen({ port, host });
console.log(`Auto Pilot server on ${publicUrl}  (UI: ${publicUrl}/?token=<admin token>)`);
