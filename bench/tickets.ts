// A made-up support-desk MCP server, used by the benchmark and the tests. Every change case in
// cases.ts is a variant of it; bench/server.ts runs one: `node bench/server.ts --case <name>`.
//
// Answers carry `fetched_at` and `request_id`, which differ on every call, the way many real servers'
// answers do. They are the noise mcp-ci has to learn to ignore.

import { randomUUID } from "node:crypto";
import type { Json, Tool } from "../src/types.ts";
import { fail, json } from "./mini-server.ts";
import type { ToolDef } from "./mini-server.ts";

export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function pick<T>(r: () => number, items: readonly T[], weights?: readonly number[]): T {
  if (!weights) return items[Math.floor(r() * items.length)];
  let x = r() * weights.reduce((s, w) => s + w, 0);
  for (let i = 0; i < items.length; i++) if ((x -= weights[i]) < 0) return items[i];
  return items[items.length - 1];
}

export const USERS = [
  { email: "ana.ruiz@example.com", name: "Ana Ruiz", team: "billing" },
  { email: "kofi.mensah@example.com", name: "Kofi Mensah", team: "billing" },
  { email: "mei.tanaka@example.com", name: "Mei Tanaka", team: "accounts" },
  { email: "lars.berg@example.com", name: "Lars Berg", team: "accounts" },
  { email: "priya.nair@example.com", name: "Priya Nair", team: "platform" },
  { email: "omar.haddad@example.com", name: "Omar Haddad", team: "platform" },
] as const;

const TITLES = [
  "Refund not received", "Cannot log in after password reset", "Invoice shows the wrong tax rate",
  "Export to CSV times out", "Two-factor code never arrives", "Card declined at checkout",
  "Duplicate charge on statement", "Address change not saved", "App crashes on photo upload",
  "Need a copy of last receipt", "Plan downgrade did not apply", "Webhook retries flooding endpoint",
];
const TAGS = ["billing", "login", "export", "mobile", "payments", "account", "api"];
export const STATUSES = ["open", "pending", "closed"] as const;
export const PRIORITIES = ["low", "normal", "high", "urgent"] as const;

export interface Ticket {
  id: string;
  title: string;
  status: string;
  priority: string;
  assignee: string;
  created: string;
  tags: string[];
  body: string;
}

export const TICKETS: Ticket[] = (() => {
  const r = rng(42);
  const out: Ticket[] = [];
  for (let i = 0; i < 60; i++) {
    const day = Math.floor(r() * 300);
    const created = new Date(Date.UTC(2026, 0, 5) + day * 86_400_000 + Math.floor(r() * 36_000) * 1000);
    const title = pick(r, TITLES);
    out.push({
      id: `T-${1001 + i}`,
      title,
      status: pick(r, STATUSES, [45, 20, 35]),
      priority: pick(r, PRIORITIES, [15, 50, 25, 10]),
      assignee: pick(r, USERS).email,
      created: created.toISOString().replace(/\.000Z$/, "Z"),
      tags: [...new Set([pick(r, TAGS), pick(r, TAGS)])].sort(),
      body: `${title}. Customer reported it on ${created.toISOString().slice(0, 10)}.`,
    });
  }
  return out;
})();

// What a version of the server is. `base` is the first version; every case changes a few of these.
export interface Variant {
  listAssigneeParam: "assignee" | "owner";
  listStrict: boolean; // reject arguments the schema doesn't list
  listMax: number;
  listDefault: number;
  listLabel: boolean;
  listDescription: string;
  pendingBug: boolean; // a code bug: status "pending" crashes the handler
  createIgnoresAssignee: boolean; // a code change in a write tool: the assignee is dropped, silently
  priorities: string[];
  ticketAssigneeKey: "assignee" | "owner";
  createdAsEpoch: boolean;
  slaField: boolean;
  requireHistory: boolean; // advertised as required, but the server still defaults it
  idAcceptsNumber: boolean;
  searchScore: boolean;
  exportTool: boolean;
  exportReadOnly: boolean;
  archiveTool: boolean;
  userDescription: string;
}

export const BASE: Variant = {
  listAssigneeParam: "assignee",
  listStrict: true,
  listMax: 100,
  listDefault: 50,
  listLabel: false,
  listDescription: "List support tickets, newest first. Filter by status or by the person assigned.",
  pendingBug: false,
  createIgnoresAssignee: false,
  priorities: [...PRIORITIES],
  ticketAssigneeKey: "assignee",
  createdAsEpoch: false,
  slaField: false,
  requireHistory: false,
  idAcceptsNumber: false,
  searchScore: true,
  exportTool: true,
  exportReadOnly: true,
  archiveTool: true,
  userDescription: "Look up a support agent by email: name, team and how many open tickets they have.",
};

export interface ListFilters {
  status?: string;
  assignee?: string;
  label?: string;
}

export function listTickets(f: ListFilters, limit: number) {
  const hits = TICKETS.filter((t) => (!f.status || t.status === f.status) && (!f.assignee || t.assignee === f.assignee) &&
    (!f.label || t.tags.includes(f.label)));
  hits.sort((a, b) => b.created.localeCompare(a.created) || a.id.localeCompare(b.id));
  return { tickets: hits.slice(0, limit), total: hits.length };
}

export function searchTickets(query: string, limit: number) {
  const terms = [...new Set(query.toLowerCase().match(/[a-z0-9]+/g) ?? [])];
  const scored = TICKETS.map((t) => {
    const words = new Set(`${t.title} ${t.tags.join(" ")}`.toLowerCase().match(/[a-z0-9]+/g) ?? []);
    const hits = terms.filter((w) => words.has(w)).length;
    return { id: t.id, title: t.title, score: terms.length ? Math.round((hits / terms.length) * 100) / 100 : 0 };
  }).filter((x) => x.score > 0);
  scored.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  return { results: scored.slice(0, limit), total: scored.length };
}

const stamp = () => ({ fetched_at: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"), request_id: randomUUID() });

export function tools(v: Variant): ToolDef[] {
  const defs: ToolDef[] = [];
  const created = new Map<string, Ticket>();
  const closed = new Set<string>();
  const find = (id: string) => TICKETS.find((t) => t.id === id) ?? created.get(id);

  const listProps: { [k: string]: Json } = {
    status: { type: "string", enum: [...STATUSES], description: "Only tickets with this status." },
    [v.listAssigneeParam]: { type: "string", description: "Email of the person the ticket is assigned to." },
    limit: { type: "integer", minimum: 1, maximum: v.listMax, default: v.listDefault, description: "How many tickets to return." },
  };
  if (v.listLabel) listProps.label = { type: "string", description: "Only tickets with this tag." };
  defs.push({
    tool: {
      name: "list_tickets",
      description: v.listDescription,
      inputSchema: { type: "object", properties: listProps, ...(v.listStrict ? { additionalProperties: false } : {}) },
      annotations: { readOnlyHint: true },
    },
    handle: (a) => {
      if (v.pendingBug && a.status === "pending") throw new Error("pending filter crashed");
      const page = listTickets({
        status: a.status as string | undefined,
        assignee: a[v.listAssigneeParam] as string | undefined,
        label: a.label as string | undefined,
      }, Number(a.limit ?? v.listDefault));
      return json({ tickets: page.tickets.map(({ id, title, status, priority, assignee }) => ({ id, title, status, priority, assignee })), total: page.total, ...stamp() });
    },
  });

  const idSchema: Json = v.idAcceptsNumber
    ? { type: ["string", "integer"], pattern: "^T-\\d+$", description: "Ticket id, like T-1001, or just its number." }
    : { type: "string", pattern: "^T-\\d+$", description: "Ticket id, like T-1001." };
  const getProps: { [k: string]: Json } = { id: idSchema };
  if (v.requireHistory) getProps.include_history = { type: "boolean", description: "Also return the ticket's change history." };
  const getSchema = { type: "object", properties: getProps, required: v.requireHistory ? ["id", "include_history"] : ["id"], additionalProperties: false };
  defs.push({
    tool: { name: "get_ticket", description: "Get one support ticket by id, with its full text and tags.", inputSchema: getSchema, annotations: { readOnlyHint: true } },
    enforced: { ...getSchema, required: ["id"] },
    handle: (a) => {
      const id = typeof a.id === "number" ? `T-${a.id}` : String(a.id);
      const t = find(id);
      if (!t) return fail(`Ticket ${id} not found`);
      const out: { [k: string]: Json } = {
        id: t.id, title: t.title, status: closed.has(t.id) ? "closed" : t.status, priority: t.priority,
        [v.ticketAssigneeKey]: t.assignee,
        created: v.createdAsEpoch ? Date.parse(t.created) / 1000 : t.created,
        tags: t.tags, body: t.body,
      };
      if (v.slaField) out.sla_due = new Date(Date.parse(t.created) + 3 * 86_400_000).toISOString().replace(/\.000Z$/, "Z");
      if (a.include_history) out.history = [{ at: t.created, change: "created" }];
      return json({ ...out, ...stamp() });
    },
  });

  const item: { [k: string]: Json } = { id: { type: "string" }, title: { type: "string" } };
  if (v.searchScore) item.score = { type: "number" };
  const outputSchema = {
    type: "object",
    properties: {
      results: { type: "array", items: { type: "object", properties: item, required: Object.keys(item) } },
      total: { type: "integer" },
    },
    required: ["results", "total"],
  };
  defs.push({
    tool: {
      name: "search_tickets",
      description: "Search ticket titles and tags for words; best matches first.",
      inputSchema: { type: "object", properties: { query: { type: "string", minLength: 1 }, limit: { type: "integer", minimum: 1, maximum: 50 } }, required: ["query"], additionalProperties: false },
      outputSchema,
      annotations: { readOnlyHint: true },
    },
    handle: (a) => {
      const found = searchTickets(String(a.query), Number(a.limit ?? 10));
      const results = found.results.map((r) => (v.searchScore ? r : { id: r.id, title: r.title }));
      const structured = { results, total: found.total };
      return { content: [{ type: "text", text: JSON.stringify(structured) }], structuredContent: structured };
    },
  });

  defs.push({
    tool: {
      name: "create_ticket",
      description: "Open a new support ticket.",
      inputSchema: {
        type: "object",
        properties: {
          title: { type: "string", minLength: 3 },
          body: { type: "string" },
          priority: { type: "string", enum: v.priorities, default: "normal" },
          assignee: { type: "string", description: "Email of the person to assign it to." },
        },
        required: ["title"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    handle: (a) => {
      const id = `T-${1061 + created.size}`;
      created.set(id, {
        id, title: String(a.title), status: "open", priority: String(a.priority ?? "normal"),
        assignee: String((v.createIgnoresAssignee ? undefined : a.assignee) ?? USERS[0].email), created: "2026-11-01T09:00:00Z", tags: [], body: String(a.body ?? ""),
      });
      return json({ id, status: "open", ...stamp() });
    },
  });

  defs.push({
    tool: {
      name: "close_ticket",
      description: "Close a support ticket, with an optional reason the customer will see.",
      inputSchema: { type: "object", properties: { id: { type: "string", pattern: "^T-\\d+$" }, reason: { type: "string" } }, required: ["id"], additionalProperties: false },
      annotations: { destructiveHint: true, idempotentHint: true },
    },
    handle: (a) => {
      if (!find(String(a.id))) return fail(`Ticket ${a.id} not found`);
      closed.add(String(a.id));
      return json({ id: a.id, status: "closed", ...stamp() });
    },
  });

  if (v.exportTool) {
    defs.push({
      tool: {
        name: "export_csv",
        description: v.exportReadOnly
          ? "Export tickets as CSV text (id, title, status, priority, assignee)."
          : "Export tickets as CSV text (id, title, status, priority, assignee), and save a copy to the shared reports folder.",
        inputSchema: { type: "object", properties: { status: { type: "string", enum: [...STATUSES] } }, additionalProperties: false },
        annotations: { readOnlyHint: v.exportReadOnly },
      },
      handle: (a) => {
        const rows = listTickets({ status: a.status as string | undefined }, 1000).tickets;
        const csv = ["id,title,status,priority,assignee", ...rows.map((t) => [t.id, `"${t.title}"`, t.status, t.priority, t.assignee].join(","))].join("\n");
        return { content: [{ type: "text", text: csv }] };
      },
    });
  }

  if (v.archiveTool) {
    defs.push({
      tool: {
        name: "archive_ticket",
        description: "Move a closed ticket to the archive. It disappears from lists and searches.",
        inputSchema: { type: "object", properties: { id: { type: "string", pattern: "^T-\\d+$" } }, required: ["id"], additionalProperties: false },
        annotations: { destructiveHint: true },
      },
      handle: (a) => json({ id: a.id, archived: true }),
    });
  }

  defs.push({
    tool: {
      name: "get_user",
      description: v.userDescription,
      inputSchema: { type: "object", properties: { email: { type: "string", description: "The agent's work email." } }, required: ["email"], additionalProperties: false },
      annotations: { readOnlyHint: true },
    },
    handle: (a) => {
      const u = USERS.find((x) => x.email === String(a.email).toLowerCase());
      if (!u) return fail(`No agent with email ${a.email}`);
      const open = TICKETS.filter((t) => t.assignee === u.email && t.status === "open").length;
      return json({ ...u, open_tickets: open, ...stamp() });
    },
  });
  return defs;
}

export function asTools(v: Variant): Tool[] {
  return tools(v).map((d) => d.tool);
}
