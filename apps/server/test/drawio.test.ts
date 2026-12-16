/** The draw.io drawing of a diagram model: same model, same file; whatever does not fit is cut, never refused. */
import { describe, expect, it } from "vitest";
import { DiagramModel } from "@auto-pilot/protocol";
import { clean, layout, toDrawio } from "../src/diagrams/drawio.js";

const model = DiagramModel.parse({
  kind: "architecture",
  title: "Loja — arquitetura",
  subtitle: "como planejado",
  layers: [
    { id: "people", label: "Pessoas", nodes: [{ id: "buyer", label: "Cliente", kind: "actor" }] },
    { id: "apps", label: "Clientes", nodes: [{ id: "Web App", label: "Loja web", kind: "client", tech: "Next 16" }, { id: "admin", label: "Painel", kind: "client" }] },
    { id: "back", label: "Serviços", nodes: [{ id: "api", label: "API", kind: "service" }, { id: "jobs", label: "Tarefas", kind: "worker" }] },
    { id: "data", label: "Dados", nodes: [{ id: "db", label: "Banco", kind: "database" }, { id: "pay", label: "Pagamentos", kind: "external" }] },
  ],
  edges: [
    { from: "buyer", to: "Web App", label: "usa" },
    { from: "Web App", to: "api", label: "HTTPS" },
    { from: "Web App", to: "admin", label: "link" },
    { from: "api", to: "db", style: "data" },
    { from: "buyer", to: "pay", label: "paga", style: "async" },
    { from: "api", to: "api" },
    { from: "api", to: "ghost" },
    { from: "Web App", to: "api", label: "de novo" },
  ],
});

describe("draw.io diagrams", () => {
  it("cleans ids and drops broken edges", () => {
    const m = clean(model);
    expect(m.layers[1]!.nodes[0]!.id).toBe("web-app");
    expect(m.edges.map((e) => `${e.from}>${e.to}`)).toEqual(["buyer>web-app", "web-app>api", "web-app>admin", "api>db", "buyer>pay"]);
  });

  it("routes edges at right angles; one that skips layers takes the right corridor", () => {
    const lay = layout(clean(model));
    for (const e of lay.edges) for (let i = 1; i < e.points.length; i++) {
      const [a, b] = [e.points[i - 1]!, e.points[i]!];
      expect(a[0] === b[0] || a[1] === b[1]).toBe(true);
    }
    const far = lay.edges.find((e) => e.to === "pay")!;
    expect(Math.max(...far.points.map((p) => p[0]))).toBeGreaterThan(lay.lanes[0]!.x + lay.laneW);
    expect(lay.legend.map((i) => i.text)).toEqual(expect.arrayContaining(["Pessoa", "Banco de dados", "Serviço externo", "Lê / grava"]));
  });

  it("draws the same file for the same model, with lanes as swimlanes and escaped text", () => {
    const a = toDrawio(model), b = toDrawio(model);
    expect(a).toBe(b);
    expect(a).toMatch(/^<mxfile host="Auto Pilot" type="device">/);
    expect(a.match(/swimlane;/g)).toHaveLength(4);
    expect(a).toContain('id="web-app" value="&lt;b&gt;Loja web&lt;/b&gt;');
    expect(a).toContain('source="web-app" target="api"');
    expect(a).toContain('parent="lane-apps"');
    expect(toDrawio(model, "en")).toContain('value="External service"');
    const tricky = DiagramModel.parse({ kind: "data", title: 'A "quoted" <b>', layers: [{ id: "x", label: "X & Y", nodes: [{ id: "edge-1", label: "T", kind: "entity", fields: ["PK id <uuid>"] }] }] });
    const x = toDrawio(tricky);
    expect(x).toContain('name="A &quot;quoted&quot; &lt;b&gt;"');
    expect(x).toContain('id="n-edge-1"');
    expect(x).toContain("PK id &amp;lt;uuid&amp;gt;");
    expect(x).not.toMatch(/<b>T/);
  });
});
