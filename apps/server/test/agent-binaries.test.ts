/** Where the server gets agent binaries when it has no Go: the release CI published for its version. */
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AgentBinaries, PendingReleaseError } from "../src/routes/agent-install.js";

describe("agent binaries without Go", () => {
  let srv: Server;
  let url = "";
  const files = new Map<string, Buffer>();
  const savedPath = process.env.PATH;

  beforeAll(async () => {
    srv = createServer((req, res) => {
      const body = files.get(req.url ?? "");
      if (!body) return res.writeHead(404).end();
      res.writeHead(200).end(body);
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    url = `http://127.0.0.1:${(srv.address() as { port: number }).port}/releases`;
    process.env.PATH = "/nonexistent"; // no go
  });
  afterAll(() => {
    process.env.PATH = savedPath;
    srv.close();
  });

  it("downloads the binary of its own version and checks it against SHA256SUMS", async () => {
    const bins = new AgentBinaries({ buildDir: mkdtempSync(join(tmpdir(), "ap-bins-")), releasesUrl: url });
    const hash = bins.version().split("+")[1];
    const bin = Buffer.from("binário de teste");
    files.set(`/releases/agent-${hash}/SHA256SUMS`, Buffer.from(`${createHash("sha256").update(bin).digest("hex")}  autopilot-agent-linux-arm64\n`));
    files.set(`/releases/agent-${hash}/autopilot-agent-linux-arm64`, bin);
    const b = await bins.get("linux", "arm64");
    expect(readFileSync(b.path, "utf8")).toBe("binário de teste");

    files.set(`/releases/agent-${hash}/autopilot-agent-linux-amd64`, Buffer.from("adulterado"));
    files.set(`/releases/agent-${hash}/SHA256SUMS`, Buffer.from(`${"0".repeat(64)}  autopilot-agent-linux-amd64\n`));
    await expect(bins.get("linux", "amd64")).rejects.toThrow(/não confere/);
  });

  it("tells the version is still being published, and serves it once it is", async () => {
    const bins = new AgentBinaries({ buildDir: mkdtempSync(join(tmpdir(), "ap-bins-")), releasesUrl: url });
    files.clear();
    await expect(bins.get("darwin", "arm64")).rejects.toThrow(/ainda está sendo publicada.*Agent binaries/s);
    await expect(bins.get("darwin", "arm64")).rejects.toBeInstanceOf(PendingReleaseError);
    // Published a moment later: the next request gets it (a failure is not cached).
    const hash = bins.version().split("+")[1];
    const bin = Buffer.from("publicado");
    files.set(`/releases/agent-${hash}/SHA256SUMS`, Buffer.from(`${createHash("sha256").update(bin).digest("hex")}  autopilot-agent-darwin-arm64\n`));
    files.set(`/releases/agent-${hash}/autopilot-agent-darwin-arm64`, bin);
    expect(readFileSync((await bins.get("darwin", "arm64")).path, "utf8")).toBe("publicado");
  });

  it("says what to do when the download fails otherwise", async () => {
    const bins = new AgentBinaries({ buildDir: mkdtempSync(join(tmpdir(), "ap-bins-")), releasesUrl: "http://127.0.0.1:9/nada" });
    await expect(bins.get("darwin", "amd64")).rejects.toThrow(/Go não está instalado.*pnpm build:agent/s);
  });
});
