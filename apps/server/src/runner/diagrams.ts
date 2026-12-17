/**
 * The diagrams of the system (architecture, data, deploy), written by the same
 * Claude run that writes the architecture or studies an existing project: no
 * run of their own. Claude describes what the system is made of; the server
 * draws it as draw.io files (diagrams/drawio.ts), exported to docs/diagrams/.
 */
import { AUTO_DIAGRAM_KINDS, DIAGRAM_KINDS, type DiagramKind, type DiagramModel } from "@auto-pilot/protocol";
import { DIAGRAM_STEMS, MAX_EDGES, MAX_FIELDS, MAX_LAYERS, MAX_NODES, MAX_PER_LAYER, toDrawio } from "../diagrams/drawio.js";
import type { StepContext } from "./executor.js";

/** What the author is asked for, beside the document. built: the code as it is; planned: the design being written. Only `kinds` are described. */
export function diagramsGuide(basis: "planned" | "built", kinds: readonly DiagramKind[] = AUTO_DIAGRAM_KINDS) {
  const only = (kind: DiagramKind, line: string) => (kinds.includes(kind) ? line : "");
  return [
    "## Diagrams",
    "Also return `diagrams`: the models of the system's diagrams (the server draws them as draw.io files; never write them yourself).",
    basis === "built"
      ? "Draw the system AS IT IS in the code you studied: what is built, not what is wished."
      : "Draw the system as the documents describe it; where code already exists, it is part of the picture.",
    only("architecture", "- `architecture` (always): the high-level view. Deployable units and stores, not classes, modules or endpoints. Layers top to bottom in the order a request travels: people (`actor`), clients (`client`: web, mobile, CLI), edge and services (`network`, `service`, `worker` for jobs and schedulers), then data (`database`, `storage`, `cache`, `queue`) and outside services (`external`). Inside a layer, put next to each other the nodes that talk the most. Group what is alike."),
    only("data", `- \`data\` (only when there are entities): one \`entity\` node per entity with \`fields\`: the primary key first (\`PK id uuid\`), then the foreign keys (\`FK order_id\`), then the few fields that explain it (${MAX_FIELDS} at most). Layers group entities by area. One \`relation\` edge per relationship, labelled with its cardinality (\`1 — N\`).`),
    only("deploy", "- `deploy` (only when it is known where it runs): layers from the outside in: the Internet (`actor`), the edge (`network`), each host or platform where code runs (its label says the environment), then managed and outside services. Nodes are what is deployed, with their `tech` (`Docker`, `systemd`). Production only. Never secrets or hostnames."),
    only("flow", "- `flow` (only when people use the product): the main journey of its main user, start to finish, as the UX describes it (or the screens and routes of the code). A `terminal` node where it starts and one where it ends; `screen` nodes for what the person sees, `action` nodes for what the system does on its own (sends the e-mail, charges the card), `decision` nodes for a branch (each way out labelled: `sim`, `não`, `pago`). Layers are the stages of the journey, in order. `transition` edges labelled with what the person does (`clica em Comprar`). The happy path plus the one or two branches that matter; not every screen."),
    only("states", "- `states` (only when an entity has a status that changes, such as an order or a subscription): one layer per entity with a lifecycle, its `state` nodes in the order they happen, a `terminal` node where it starts, and `transition` edges labelled with the event or action that moves it (`pagamento aprovado`, `cancelar`). Only states the code or the documents name."),
    only("components", "- `components`: inside the system, one layer per deployable unit (service, app, worker) with its main modules as `component` nodes (a module is a folder or package with one responsibility, not a file or class); `sync` edges for what each module calls or imports, labelled with what it uses (`autentica`, `consulta preços`). Only modules that matter to understand the code; group the small ones."),
    only("integrations", "- `integrations`: the system as one or two `service` nodes in the middle layer, and every outside service it talks to as an `external` node (payment, e-mail, login, storage, analytics), grouped in layers by purpose. Each edge says what goes or comes back (`cobrança`, `webhook de pagamento`) with `sync` for a call and `async` for a webhook or event; `tech` says the product (`Stripe`, `SES`). Only what the code or the documents name."),
    only("permissions", "- `permissions` (only when there is more than one kind of user or an admin): one `actor` node per role in the top layer, then layers of areas of the product as `component` nodes (`Pedidos`, `Relatórios`, `Configurações`); one edge per role and area it can use, labelled with what it may do there (`ver`, `editar`, `aprovar`). A role with no edge to an area cannot use it. Only roles and rules the code or the documents name."),
    only("events", "- `events` (only when the system uses queues, topics, webhooks or events): producers on the top layer, each queue or topic as a `queue` node in the middle layer (its label is the event or topic name), consumers on the bottom layer; `async` edges from producer to queue (`publica`) and from queue to consumer (`consome`). `tech` says the broker (`RabbitMQ`, `SQS`, `Postgres LISTEN`)."),
    only("sequence", "- `sequence`: the most critical operation of the product (the one whose failure hurts most, such as paying or signing up), step by step in time. ONE layer whose nodes are the participants in order from left to right (`actor` first, then `client`, services, stores and `external`). The edges ARE the messages, in the order they happen, and the same pair may repeat: `sync` for a call, `async` for a message or event, `reply` for an answer back (`200 OK`, `token`); labels say what is sent. At most 20 messages; only the main path. `title` names the operation."),
    only("dataflow", "- `dataflow`: where the data comes from, where it goes and where it stays. Sources (`actor`, `external`) on the top layer, the parts that process it in the middle, stores (`database`, `storage`, `cache`) and outside destinations at the bottom; `data` edges labelled with the data itself (`cadastro`, `cartão`, `logs`). Mark every store or edge that carries personal data by ending its label with ` (dados pessoais)` (in the documents' language). Never secrets."),
    `Every model: at most ${MAX_LAYERS} layers, ${MAX_PER_LAYER} nodes per layer, ${MAX_NODES} nodes and ${MAX_EDGES} edges. ids are lower-case letters, digits, - and _, unique in the model. Every node has a short \`label\` (its role) and \`tech\` (product and major version) when known. Every edge has a 1-3 word \`label\` (\`HTTPS / JSON\`, \`SQL\`, \`publish\`) and a \`style\`: \`sync\` call, \`async\` message or event, \`data\` reads and writes a store, \`relation\` only between entities; \`both: true\` only for a real two-way exchange; one edge per pair of nodes (except in a sequence). \`title\`: the product's name and the diagram's name; \`subtitle\`: what it shows, as planned or as built. Texts in the documents' language.`,
  ].filter(Boolean).join("\n");
}

/** Writes docs/diagrams/<stem>.drawio in the workspace, on the machine, one per kind. */
export async function exportDiagrams(ctx: StepContext, diagrams: DiagramModel[] | undefined, language: string, scope: readonly DiagramKind[] = DIAGRAM_KINDS) {
  const done = new Set<string>();
  for (const d of diagrams ?? []) {
    if (!scope.includes(d.kind)) continue;
    if (done.has(d.kind)) continue;
    done.add(d.kind);
    const path = ctx.path.join(ctx.cwd, "docs", "diagrams", `${DIAGRAM_STEMS[d.kind]}.drawio`);
    await ctx.machine.call("write_file", { path, content: toDrawio(d, language) }, { signal: ctx.signal });
    ctx.emit("log", `exported docs/diagrams/${DIAGRAM_STEMS[d.kind]}.drawio`);
  }
}
