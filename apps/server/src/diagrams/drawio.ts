/**
 * Draws a diagram model as a draw.io file, always the same way for the same
 * model (a port of dev-kit's dev_diagram.py): layers are swimlanes from top to
 * bottom, nodes sit left to right inside them in draw.io's own palette
 * (cylinders for data, dashed boxes for outside services, tables for
 * entities), and edges run at right angles between the layers; one that skips
 * layers takes a corridor down the right side. Claude writes the model; this
 * file never trusts it: whatever does not fit is cut or dropped, not refused.
 */
import type { DiagramKind, DiagramModel } from "@auto-pilot/protocol";

type NodeKind = DiagramModel["layers"][number]["nodes"][number]["kind"];
type EdgeStyle = DiagramModel["edges"][number]["style"];

export const MAX_LAYERS = 8;
export const MAX_PER_LAYER = 8;
export const MAX_NODES = 40;
export const MAX_EDGES = 80;
export const MAX_FIELDS = 12;

/** The file name of each kind, in docs/diagrams/ and on download. */
export const DIAGRAM_STEMS: Record<DiagramKind, string> = { architecture: "architecture", data: "data-model", deploy: "deployment", flow: "user-flow", states: "states",
  components: "components", integrations: "integrations", permissions: "permissions", events: "events", sequence: "sequence", dataflow: "data-flow",
};

// fill, stroke and the shape of each kind (draw.io's own palette)
const KINDS: Record<NodeKind, [fill: string, stroke: string, shape: string]> = {
  actor: ["#ffffff", "#36393d", "umlActor"],
  client: ["#dae8fc", "#6c8ebf", "rounded"],
  service: ["#d5e8d4", "#82b366", "rounded"],
  worker: ["#ffe6cc", "#d79b00", "rounded"],
  database: ["#fff2cc", "#d6b656", "cylinder"],
  storage: ["#fff2cc", "#d6b656", "cylinder"],
  queue: ["#e1d5e7", "#9673a6", "process"],
  cache: ["#f8cecc", "#b85450", "rounded"],
  external: ["#f5f5f5", "#666666", "external"],
  network: ["#b1ddf0", "#10739e", "rounded"],
  component: ["#ffffff", "#36393d", "rounded"],
  entity: ["#dae8fc", "#6c8ebf", "entity"],
  screen: ["#dae8fc", "#6c8ebf", "rounded"],
  action: ["#d5e8d4", "#82b366", "rounded"],
  decision: ["#fff2cc", "#d6b656", "rhombus"],
  state: ["#e1d5e7", "#9673a6", "state"],
  terminal: ["#f5f5f5", "#36393d", "ellipse"],
};
const EDGE_STYLES: readonly EdgeStyle[] = ["sync", "async", "data", "relation", "transition", "reply"];

const LEGEND: Record<"pt" | "en", Record<string, string>> = {
  pt: {
    actor: "Pessoa", client: "Cliente", service: "Serviço", worker: "Tarefa em segundo plano", database: "Banco de dados", storage: "Armazenamento",
    queue: "Fila / eventos", cache: "Cache", external: "Serviço externo", network: "Rede / borda", component: "Componente", entity: "Entidade",
    screen: "Tela", action: "Ação do sistema", decision: "Decisão", state: "Estado", terminal: "Início / fim",
    sync: "Chamada", async: "Mensagem / evento", data: "Lê / grava", relation: "Relacionamento", transition: "Transição", reply: "Resposta",
  },
  en: {
    actor: "User", client: "Client", service: "Service", worker: "Worker / job", database: "Database", storage: "Storage",
    queue: "Queue / events", cache: "Cache", external: "External service", network: "Network / edge", component: "Component", entity: "Entity",
    screen: "Screen", action: "System action", decision: "Decision", state: "State", terminal: "Start / end",
    sync: "Call", async: "Message / event", data: "Reads / writes", relation: "Relationship", transition: "Transition", reply: "Reply",
  },
};

const NODE_W = 180, NODE_H = 72, NODE_GAP = 48;
const LANE_HEAD = 30, LANE_PAD = 22, LANE_PAD_X = 28;
const GAP_MIN = 56, TRACK = 14;
const MARGIN = 32, TITLE_H = 58;
const SMALL_W = 6.0;
const FIELD_H = 18, ENTITY_HEAD = 30;
/** Height of an actor's figure; its name goes under it, inside the node's place. */
const ACTOR_H = 40;

export interface CleanNode { id: string; label: string; kind: NodeKind; tech: string; fields: string[] }
export interface CleanModel {
  kind: DiagramKind;
  title: string;
  subtitle: string;
  layers: { id: string; label: string; nodes: CleanNode[] }[];
  edges: { from: string; to: string; label: string; style: EdgeStyle; both: boolean }[];
}

const fold = (v: unknown, limit: number) => {
  const s = typeof v === "string" ? v.split(/\s+/).filter(Boolean).join(" ") : "";
  return s.length > limit ? `${s.slice(0, limit - 1)}…` : s;
};

/** The model made safe to draw: texts folded and cut, ids unique, limits kept, broken edges dropped. */
export function clean(m: DiagramModel): CleanModel {
  // The draw.io file has cells of its own with these ids.
  const seen = new Set<string>(["0", "1", "title"]);
  const ids = new Map<string, string>();
  const idOf = (raw: string, fallback: string) => {
    let base = raw.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^[-_]+/, "").slice(0, 40) || fallback;
    if (/^(edge|legend)-/.test(base)) base = `n-${base}`;
    let id = base, n = 2;
    while (seen.has(id)) id = `${base.slice(0, 36)}-${n++}`;
    seen.add(id);
    return id;
  };
  let total = 0;
  const layers: CleanModel["layers"] = [];
  m.layers.slice(0, MAX_LAYERS).forEach((lay, li) => {
    const nodes: CleanNode[] = [];
    for (const [ni, n] of lay.nodes.slice(0, MAX_PER_LAYER).entries()) {
      if (total >= MAX_NODES) break;
      if (ids.has(n.id)) continue;
      const id = idOf(n.id, `n${li}-${ni}`);
      ids.set(n.id, id);
      const kind = (n.kind in KINDS ? n.kind : "component") as NodeKind;
      nodes.push({
        id,
        label: fold(n.label, 48) || id,
        kind,
        tech: fold(n.tech, 40),
        fields: kind === "entity" ? (n.fields ?? []).slice(0, MAX_FIELDS).map((f) => fold(f, 40)).filter(Boolean) : [],
      });
      total++;
    }
    if (nodes.length) layers.push({ id: idOf(`lane-${lay.id}`, `lane-${li}`), label: fold(lay.label, 40) || " ", nodes });
  });
  const pairs = new Set<string>();
  const edges: CleanModel["edges"] = [];
  for (const e of m.edges) {
    if (edges.length >= MAX_EDGES) break;
    const a = ids.get(e.from), b = ids.get(e.to);
    // A sequence repeats pairs on purpose (a call, later another): only its order matters.
    if (!a || !b || a === b || (m.kind !== "sequence" && pairs.has(`${a}\0${b}`))) continue;
    pairs.add(`${a}\0${b}`);
    const style = EDGE_STYLES.includes(e.style) ? e.style : "sync";
    edges.push({ from: a, to: b, label: fold(e.label, 32), style, both: e.both === true });
  }
  return { kind: m.kind, title: fold(m.title, 80) || "Diagrama", subtitle: fold(m.subtitle, 120), layers, edges };
}

// ---------------------------------------------------------------------------- layout

type Pt = [number, number];
interface PlacedNode extends CleanNode { x: number; y: number; w: number; h: number }
interface Lane { id: string; label: string; x: number; y: number; w: number; h: number }
interface PlacedEdge {
  from: string; to: string; label: string; style: EdgeStyle; both: boolean;
  points: Pt[]; aSide: Side; bSide: Side; aFrac: number; bFrac: number;
}
type Side = "t" | "b" | "l" | "r";
interface LegendItem { key: string; text: string; swatch: "kind" | "edge"; x: number; y: number }
export interface Layout { lanes: Lane[]; nodes: Map<string, PlacedNode>; edges: PlacedEdge[]; width: number; height: number; legend: LegendItem[]; laneW: number }

const nodeH = (n: CleanNode) => (n.kind === "entity" ? Math.max(NODE_H, ENTITY_HEAD + FIELD_H * n.fields.length + 8) : NODE_H);

export function layout(m: CleanModel, language = "pt-BR"): Layout {
  const layers = m.layers;
  const where = new Map<string, [number, number]>();
  layers.forEach((lay, li) => lay.nodes.forEach((n, ni) => where.set(n.id, [li, ni])));
  const widest = Math.max(1, ...layers.map((l) => l.nodes.length));
  // The gap between neighbours grows so the label of an edge drawn between them fits.
  const gap = Math.max(
    NODE_GAP,
    ...m.edges
      .filter((e) => where.get(e.from)![0] === where.get(e.to)![0] && Math.abs(where.get(e.from)![1] - where.get(e.to)![1]) === 1)
      .map((e) => e.label.length * SMALL_W + 28),
  );
  const laneW = Math.max(widest * NODE_W + (widest - 1) * gap + 2 * LANE_PAD_X, m.title.length * 11, m.subtitle.length * SMALL_W, 360);
  const laneHs = layers.map((lay) => LANE_HEAD + 2 * LANE_PAD + Math.max(...lay.nodes.map(nodeH)));

  // 1. what each edge needs: its sides, the gaps it crosses and whether it takes the corridor
  type Plan = {
    e: CleanModel["edges"][number]; kind: string; aSide: Side; bSide: Side; gaps: number[]; tracks: number[]; corridor?: number;
    aPt?: Pt; bPt?: Pt; aFrac?: number; bFrac?: number;
  };
  const plans: Plan[] = m.edges.map((e) => {
    const [la, na] = where.get(e.from)!, [lb, nb] = where.get(e.to)!;
    const p = (kind: string, aSide: Side, bSide: Side, gaps: number[]): Plan => ({ e, kind, aSide, bSide, gaps, tracks: [] });
    if (la === lb && Math.abs(na - nb) === 1) return p("beside", nb > na ? "r" : "l", nb > na ? "l" : "r", []);
    if (la === lb) return p("under", "b", "b", [la]);
    if (lb === la + 1) return p("down", "b", "t", [la]);
    if (lb === la - 1) return p("up", "t", "b", [lb]);
    if (lb > la) return p("far_down", "b", "t", [la, lb - 1]);
    return p("far_up", "t", "b", [la - 1, lb]);
  });

  // 2. tracks: one height per edge in each gap it crosses, one x per edge in the corridor
  const tracks = new Map<number, number>();
  let corridor = 0;
  for (const p of plans) {
    for (const g of p.gaps) {
      p.tracks.push(tracks.get(g) ?? 0);
      tracks.set(g, (tracks.get(g) ?? 0) + 1);
    }
    if (p.kind.startsWith("far_")) p.corridor = corridor++;
  }
  const gapH = new Map<number, number>();
  for (const [g, n] of tracks) gapH.set(g, Math.max(GAP_MIN, (n + 1) * TRACK + 16));

  // 3. lanes and nodes
  const x0 = MARGIN;
  let y = MARGIN + TITLE_H;
  const lanes: Lane[] = [];
  const nodes = new Map<string, PlacedNode>();
  layers.forEach((lay, li) => {
    const n = lay.nodes.length;
    const content = n * NODE_W + (n - 1) * gap;
    const nx = x0 + (laneW - content) / 2;
    lanes.push({ id: lay.id, label: lay.label, x: x0, y, w: laneW, h: laneHs[li]! });
    lay.nodes.forEach((node, ni) => nodes.set(node.id, { ...node, x: nx + ni * (NODE_W + gap), y: y + LANE_HEAD + LANE_PAD, w: NODE_W, h: nodeH(node) }));
    y += laneHs[li]! + (gapH.get(li) ?? (li < layers.length - 1 ? GAP_MIN : 0));
  });
  const gapTop = lanes.map((l) => l.y + l.h);
  const corridorX = x0 + laneW + 24;
  const width = corridorX + (corridor ? corridor * TRACK + 8 : -24) + MARGIN;
  const height = y;
  const trackY = (g: number, k: number) => gapTop[g]! + 8 + ((k + 1) * ((gapH.get(g) ?? GAP_MIN) - 16)) / ((tracks.get(g) ?? 0) + 1);

  // 4. ports: the attachments on each side of a node, spread in the order of where the other end is
  const sides = new Map<string, { x: number; order: number; end: "a" | "b"; p: Plan }[]>();
  plans.forEach((p, order) => {
    const farX = p.kind.startsWith("far_") ? corridorX + (p.corridor ?? 0) * TRACK : null;
    for (const [end, nid, side, other] of [["a", p.e.from, p.aSide, p.e.to], ["b", p.e.to, p.bSide, p.e.from]] as const) {
      const o = nodes.get(other)!;
      const key = `${nid}\0${side}`;
      if (!sides.has(key)) sides.set(key, []);
      sides.get(key)!.push({ x: farX ?? o.x + o.w / 2, order, end, p });
    }
  });
  for (const [key, list] of sides) {
    const [nid, side] = key.split("\0") as [string, Side];
    list.sort((a, b) => a.x - b.x || a.order - b.order);
    const nd = nodes.get(nid)!;
    list.forEach(({ end, p }, j) => {
      const f = (j + 1) / (list.length + 1);
      const pt: Pt =
        side === "t" || side === "b"
          ? [nd.x + nd.w * f, nd.y + (side === "t" ? 0 : nd.h)]
          : // along the common height of a lane's nodes, so a side-to-side line stays straight
            [nd.x + (side === "l" ? 0 : nd.w), nd.y + NODE_H * f];
      if (end === "a") (p.aPt = pt), (p.aFrac = f);
      else (p.bPt = pt), (p.bFrac = f);
    });
  }

  // 5. routes
  const edges: PlacedEdge[] = plans.map((p) => {
    const [ax, ay] = p.aPt!, [bx, by] = p.bPt!;
    let pts: Pt[];
    if (p.kind === "beside") pts = Math.abs(ay - by) < 1 ? [[ax, ay], [bx, ay]] : [[ax, ay], [(ax + bx) / 2, ay], [(ax + bx) / 2, by], [bx, by]];
    else if (p.kind === "down" || p.kind === "up" || p.kind === "under") {
      const ty = trackY(p.gaps[0]!, p.tracks[0]!);
      pts = [[ax, ay], [ax, ty], [bx, ty], [bx, by]];
    } else {
      const cx = corridorX + p.corridor! * TRACK;
      const t1 = trackY(p.gaps[0]!, p.tracks[0]!), t2 = trackY(p.gaps[1]!, p.tracks[1]!);
      pts = [[ax, ay], [ax, t1], [cx, t1], [cx, t2], [bx, t2], [bx, by]];
    }
    return { ...p.e, points: simplify(pts), aSide: p.aSide, bSide: p.bSide, aFrac: p.aFrac!, bFrac: p.bFrac! };
  });

  // the legend: one item per kind and edge style used, in rows that fit the picture
  const words = LEGEND[language.toLowerCase().startsWith("pt") ? "pt" : "en"];
  const used: string[] = [];
  for (const lay of layers) for (const n of lay.nodes) if (!used.includes(n.kind)) used.push(n.kind);
  const styles = EDGE_STYLES.filter((s) => m.edges.some((e) => e.style === s));
  const fullW = Math.max(width, x0 + laneW + MARGIN);
  const legend: LegendItem[] = [];
  let lx = MARGIN, ly = height + 24;
  for (const [key, swatch] of [...used.map((k) => [k, "kind"] as const), ...styles.map((s) => [s, "edge"] as const)]) {
    const text = words[key] ?? key;
    const iw = (swatch === "kind" ? 24 : 32) + text.length * SMALL_W;
    if (lx > MARGIN && lx + iw > fullW - MARGIN) (lx = MARGIN), (ly += 22);
    legend.push({ key, text, swatch, x: lx, y: ly });
    lx += iw + 18;
  }
  return { lanes, nodes, edges, width: fullW, height: (legend.length ? ly + 8 : height) + MARGIN, legend, laneW };
}

function simplify(pts: Pt[]): Pt[] {
  const out: Pt[] = [];
  for (const [x, y] of pts) {
    const pt: Pt = [Math.round(x * 10) / 10, Math.round(y * 10) / 10];
    const last = out.at(-1);
    if (last && Math.abs(last[0] - pt[0]) < 0.5 && Math.abs(last[1] - pt[1]) < 0.5) continue;
    out.push(pt);
  }
  // drop middle points on a straight line
  for (let i = 1; i < out.length - 1; ) {
    const [x1, y1] = out[i - 1]!, [x2, y2] = out[i]!, [x3, y3] = out[i + 1]!;
    if ((Math.abs(x1 - x2) < 0.5 && Math.abs(x2 - x3) < 0.5) || (Math.abs(y1 - y2) < 0.5 && Math.abs(y2 - y3) < 0.5)) out.splice(i, 1);
    else i++;
  }
  return out;
}

// ---------------------------------------------------------------------------- draw.io

const f = (v: number) => String(Math.round(v * 10) / 10);
const html = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const attr = (s: string) => html(s).replace(/"/g, "&quot;").replace(/\n/g, "&#10;");

const SHAPE: Record<string, string> = {
  rounded: "rounded=1;arcSize=12;",
  cylinder: "shape=cylinder3;boundedLbl=1;size=9;",
  process: "shape=process;size=0.07;",
  external: "rounded=1;arcSize=12;dashed=1;",
  umlActor: "shape=umlActor;verticalLabelPosition=bottom;verticalAlign=top;outlineConnect=0;",
  entity: "rounded=0;verticalAlign=top;align=left;spacingLeft=8;spacingTop=4;",
  rhombus: "rhombus;",
  state: "rounded=1;arcSize=40;",
  ellipse: "ellipse;",
};
const dashOf = (s: EdgeStyle) => (s === "async" || s === "reply" ? "dashed=1;dashPattern=6 4;" : s === "data" ? "dashed=1;dashPattern=2 3;" : "");
const arrowOf = (s: EdgeStyle) => (s === "relation" ? "endArrow=none;" : s === "reply" ? "endArrow=open;endFill=0;" : "endArrow=classic;endFill=1;");

/** The model as an uncompressed draw.io file: lanes are swimlanes, nodes their children, edges keep their routes and ports. */
export function toDrawio(model: DiagramModel, language = "pt-BR"): string {
  const m = clean(model);
  if (m.kind === "sequence") return sequenceDrawio(m, language);
  const lay = layout(m, language);
  const cells = ['<mxCell id="0"/>', '<mxCell id="1" parent="0"/>'];
  const laneOf = new Map<string, Lane>();
  m.layers.forEach((l, i) => l.nodes.forEach((n) => laneOf.set(n.id, lay.lanes[i]!)));
  for (const ln of lay.lanes) {
    cells.push(
      `<mxCell id="${ln.id}" value="${attr(html(ln.label))}" style="swimlane;collapsible=0;startSize=${LANE_HEAD};rounded=1;arcSize=2;fillColor=#fafafa;swimlaneFillColor=#fafafa;strokeColor=#c8c8c8;fontColor=#333333;fontStyle=1;align=left;spacingLeft=12;html=1;" vertex="1" parent="1">` +
        `<mxGeometry x="${f(ln.x)}" y="${f(ln.y)}" width="${f(ln.w)}" height="${f(ln.h)}" as="geometry"/></mxCell>`,
    );
  }
  for (const n of lay.nodes.values()) {
    let [fill, stroke, shape] = KINDS[n.kind];
    let value = `<b>${html(n.label)}</b>` + (n.tech ? `<br><font style="font-size:11px" color="#555555">[${html(n.tech)}]</font>` : "");
    if (shape === "entity") {
      value = `<div style="text-align:center"><b>${html(n.label)}</b></div><hr>` + n.fields.map(html).join("<br>");
      fill = "#ffffff";
    }
    const ln = laneOf.get(n.id)!;
    let x = n.x - ln.x, w = n.w, h = n.h;
    const y = n.y - ln.y;
    if (shape === "umlActor") (x = x + w / 2 - 14), (w = 28), (h = ACTOR_H);
    cells.push(
      `<mxCell id="${n.id}" value="${attr(value)}" style="${SHAPE[shape]}whiteSpace=wrap;html=1;fillColor=${fill};strokeColor=${stroke};fontColor=#1a1a1a;fontFamily=Helvetica;fontSize=13;" vertex="1" parent="${ln.id}">` +
        `<mxGeometry x="${f(x)}" y="${f(y)}" width="${f(w)}" height="${f(h)}" as="geometry"/></mxCell>`,
    );
  }
  /**
   * Where an edge meets a node, as draw.io styles. An actor is a small figure with its name under it,
   * drawn in the middle of its place: its ports keep the place's spread (in pixels from the middle),
   * and a line leaving downwards starts under the name, not across it.
   */
  const port = (end: "exit" | "entry", nodeId: string, side: Side, v: number) => {
    const n = lay.nodes.get(nodeId)!;
    if (n.kind === "actor") {
      const [x, dx] = side === "t" || side === "b" ? [0.5, (v - 0.5) * n.w] : [side === "l" ? 0 : 1, 0];
      const [y, dy] = side === "t" ? [0, 0] : side === "b" ? [1, n.h - ACTOR_H + 4] : [0.5, 0];
      return `${end}X=${f(x)};${end}Y=${f(y)};${end}Dx=${f(dx)};${end}Dy=${f(dy)};`;
    }
    const [x, y] = side === "t" ? [v, 0] : side === "b" ? [v, 1] : side === "l" ? [0, v] : [1, v];
    return `${end}X=${f(x)};${end}Y=${f(y)};${end}Dx=0;${end}Dy=0;`;
  };
  lay.edges.forEach((e, i) => {
    const both = e.both && e.style !== "relation" ? "startArrow=classic;startFill=1;" : "";
    const arrow = arrowOf(e.style);
    const pts = e.points.slice(1, -1).map(([x, y]) => `<mxPoint x="${f(x)}" y="${f(y)}"/>`).join("");
    cells.push(
      `<mxCell id="edge-${i + 1}" value="${attr(html(e.label))}" style="edgeStyle=orthogonalEdgeStyle;rounded=0;html=1;${arrow}${both}${dashOf(e.style)}strokeColor=#333333;strokeWidth=1.5;fontColor=#333333;fontSize=11;labelBackgroundColor=#ffffff;` +
        `${port("exit", e.from, e.aSide, e.aFrac)}${port("entry", e.to, e.bSide, e.bFrac)}" edge="1" parent="1" source="${e.from}" target="${e.to}">` +
        `<mxGeometry relative="1" as="geometry">${pts ? `<Array as="points">${pts}</Array>` : ""}</mxGeometry></mxCell>`,
    );
  });
  cells.push(
    `<mxCell id="title" value="${attr(`<b>${html(m.title)}</b>` + (m.subtitle ? `<br><font style="font-size:12px" color="#666666">${html(m.subtitle)}</font>` : ""))}" ` +
      `style="text;html=1;align=left;verticalAlign=top;fontSize=20;fontColor=#1a1a1a;" vertex="1" parent="1">` +
      `<mxGeometry x="${MARGIN}" y="${MARGIN}" width="${f(lay.laneW)}" height="${TITLE_H - 8}" as="geometry"/></mxCell>`,
  );
  lay.legend.forEach((it, i) => {
    if (it.swatch === "kind") {
      const [fill, stroke, shape] = KINDS[it.key as NodeKind];
      cells.push(
        `<mxCell id="legend-${i + 1}" value="" style="rounded=1;arcSize=20;html=1;fillColor=${fill};strokeColor=${stroke};${shape === "external" ? "dashed=1;" : ""}" vertex="1" parent="1">` +
          `<mxGeometry x="${f(it.x)}" y="${f(it.y - 10)}" width="18" height="12" as="geometry"/></mxCell>`,
      );
    } else {
      const s = it.key as EdgeStyle;
      cells.push(
        `<mxCell id="legend-${i + 1}" value="" style="html=1;rounded=0;strokeColor=#333333;strokeWidth=1.5;${dashOf(s)}${arrowOf(s)}" edge="1" parent="1">` +
          `<mxGeometry relative="1" as="geometry"><mxPoint x="${f(it.x)}" y="${f(it.y - 4)}" as="sourcePoint"/><mxPoint x="${f(it.x + 26)}" y="${f(it.y - 4)}" as="targetPoint"/></mxGeometry></mxCell>`,
      );
    }
    const tx = it.x + (it.swatch === "kind" ? 24 : 32);
    cells.push(
      `<mxCell id="legend-${i + 1}-text" value="${attr(html(it.text))}" style="text;html=1;align=left;verticalAlign=middle;fontSize=11;fontColor=#555555;spacing=0;" vertex="1" parent="1">` +
        `<mxGeometry x="${f(tx)}" y="${f(it.y - 12)}" width="${f(it.text.length * SMALL_W + 12)}" height="16" as="geometry"/></mxCell>`,
    );
  });
  const W = Math.ceil(lay.width) + 1, H = Math.ceil(lay.height) + 1;
  return (
    `<mxfile host="Auto Pilot" type="device">\n<diagram id="${m.kind}" name="${attr(m.title)}">\n` +
    `<mxGraphModel dx="${W}" dy="${H}" grid="1" gridSize="10" guides="1" tooltips="1" connect="1" arrows="1" fold="1" page="1" pageScale="1" pageWidth="${W}" pageHeight="${H}" background="#ffffff" math="0" shadow="0">\n<root>\n` +
    cells.join("\n") +
    "\n</root>\n</mxGraphModel>\n</diagram>\n</mxfile>\n"
  );
}

// ---------------------------------------------------------------------------- sequence

const SEQ_COL = NODE_W + NODE_GAP, SEQ_HEAD = 56, SEQ_STEP = 44;

/**
 * A sequence: every node, in order, is a participant with its box on top and a dashed
 * lifeline down; every edge, in order, is a numbered message from one lifeline to the other.
 */
function sequenceDrawio(m: CleanModel, language: string): string {
  const words = LEGEND[language.toLowerCase().startsWith("pt") ? "pt" : "en"];
  const people = m.layers.flatMap((l) => l.nodes);
  const top = MARGIN + TITLE_H, lifeTop = top + SEQ_HEAD;
  const center = new Map(people.map((n, i) => [n.id, MARGIN + i * SEQ_COL + NODE_W / 2]));
  const end = lifeTop + 24 + m.edges.length * SEQ_STEP;
  const width = Math.max(MARGIN * 2 + people.length * SEQ_COL - NODE_GAP, 480);
  const cells = ['<mxCell id="0"/>', '<mxCell id="1" parent="0"/>'];
  cells.push(
    `<mxCell id="title" value="${attr(`<b>${html(m.title)}</b>` + (m.subtitle ? `<br><font style="font-size:12px" color="#666666">${html(m.subtitle)}</font>` : ""))}" ` +
      `style="text;html=1;align=left;verticalAlign=top;fontSize=20;fontColor=#1a1a1a;" vertex="1" parent="1">` +
      `<mxGeometry x="${MARGIN}" y="${MARGIN}" width="${f(width - 2 * MARGIN)}" height="${TITLE_H - 8}" as="geometry"/></mxCell>`,
  );
  people.forEach((n, i) => {
    const [fill, stroke, shape] = KINDS[n.kind];
    const x = MARGIN + i * SEQ_COL;
    const value = `<b>${html(n.label)}</b>` + (n.tech ? `<br><font style="font-size:11px" color="#555555">[${html(n.tech)}]</font>` : "");
    const style = shape === "cylinder" ? SHAPE.cylinder : shape === "external" ? SHAPE.external : SHAPE.rounded;
    cells.push(
      `<mxCell id="${n.id}" value="${attr(value)}" style="${style}whiteSpace=wrap;html=1;fillColor=${fill};strokeColor=${stroke};fontColor=#1a1a1a;fontFamily=Helvetica;fontSize=13;" vertex="1" parent="1">` +
        `<mxGeometry x="${f(x)}" y="${f(top)}" width="${NODE_W}" height="${SEQ_HEAD - 8}" as="geometry"/></mxCell>`,
      `<mxCell id="life-${i + 1}" value="" style="html=1;endArrow=none;dashed=1;dashPattern=4 4;strokeColor=#999999;" edge="1" parent="1">` +
        `<mxGeometry relative="1" as="geometry"><mxPoint x="${f(x + NODE_W / 2)}" y="${f(top + SEQ_HEAD - 8)}" as="sourcePoint"/><mxPoint x="${f(x + NODE_W / 2)}" y="${f(end)}" as="targetPoint"/></mxGeometry></mxCell>`,
    );
  });
  m.edges.forEach((e, i) => {
    const y = lifeTop + 24 + i * SEQ_STEP;
    const label = `${i + 1}. ${e.label}`.trim();
    cells.push(
      `<mxCell id="edge-${i + 1}" value="${attr(html(label))}" style="html=1;rounded=0;${arrowOf(e.style)}${dashOf(e.style)}strokeColor=#333333;strokeWidth=1.5;fontColor=#333333;fontSize=11;verticalAlign=bottom;labelBackgroundColor=#ffffff;" edge="1" parent="1">` +
        `<mxGeometry relative="1" as="geometry"><mxPoint x="${f(center.get(e.from)!)}" y="${f(y)}" as="sourcePoint"/><mxPoint x="${f(center.get(e.to)!)}" y="${f(y)}" as="targetPoint"/></mxGeometry></mxCell>`,
    );
  });
  // the legend: one item per message style used
  let lx = MARGIN;
  const ly = end + 28;
  EDGE_STYLES.filter((s) => m.edges.some((e) => e.style === s)).forEach((s, i) => {
    const text = words[s] ?? s;
    cells.push(
      `<mxCell id="legend-${i + 1}" value="" style="html=1;rounded=0;strokeColor=#333333;strokeWidth=1.5;${dashOf(s)}${arrowOf(s)}" edge="1" parent="1">` +
        `<mxGeometry relative="1" as="geometry"><mxPoint x="${f(lx)}" y="${f(ly - 4)}" as="sourcePoint"/><mxPoint x="${f(lx + 26)}" y="${f(ly - 4)}" as="targetPoint"/></mxGeometry></mxCell>`,
      `<mxCell id="legend-${i + 1}-text" value="${attr(html(text))}" style="text;html=1;align=left;verticalAlign=middle;fontSize=11;fontColor=#555555;spacing=0;" vertex="1" parent="1">` +
        `<mxGeometry x="${f(lx + 32)}" y="${f(ly - 12)}" width="${f(text.length * SMALL_W + 12)}" height="16" as="geometry"/></mxCell>`,
    );
    lx += 32 + text.length * SMALL_W + 18;
  });
  const W = Math.ceil(width) + 1, H = Math.ceil(ly + MARGIN) + 1;
  return (
    `<mxfile host="Auto Pilot" type="device">\n<diagram id="${m.kind}" name="${attr(m.title)}">\n` +
    `<mxGraphModel dx="${W}" dy="${H}" grid="1" gridSize="10" guides="1" tooltips="1" connect="1" arrows="1" fold="1" page="1" pageScale="1" pageWidth="${W}" pageHeight="${H}" background="#ffffff" math="0" shadow="0">\n<root>\n` +
    cells.join("\n") +
    "\n</root>\n</mxGraphModel>\n</diagram>\n</mxfile>\n"
  );
}
