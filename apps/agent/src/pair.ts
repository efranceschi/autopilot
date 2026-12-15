import { generateKeyPairSync } from "node:crypto";
import { hostname } from "node:os";
import { PairResponse } from "@auto-pilot/protocol";
import type { AgentConfig } from "./config.js";

/** Registers this machine with a one-time code. Only the public key is sent. */
export async function pair(serverUrl: string, code: string): Promise<AgentConfig> {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const res = await fetch(new URL("/api/agents/pair", serverUrl), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      code: code.trim().toUpperCase(),
      publicKey: publicKey.export({ format: "der", type: "spki" }).toString("base64"),
      hostname: hostname(),
    }),
  });
  if (!res.ok) throw new Error(`pairing failed: ${res.status} ${await res.text()}`);
  const body = PairResponse.parse(await res.json());
  return {
    serverUrl,
    wsUrl: body.wsUrl,
    agentId: body.agentId,
    privateKeyPem: privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
    allowedRoots: [],
    maxParallelSteps: 2,
    serverPublicKey: body.serverKey,
  };
}
