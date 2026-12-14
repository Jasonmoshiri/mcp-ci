// The benchmark: record simulated agent traffic against version 1 of the tickets server (through
// `mcp-ci record`, the way a team would), then check each change case three ways and score them
// against the truth in cases.ts.
//
//   node bench/run.ts [--calls 400] [--seed 7] [--out docs/results.md] [--example docs/example-comment.md]
//   node bench/run.ts --record-only --keep calls.jsonl   (just the recording, for trying the command line)

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { runCheck } from "../src/check.ts";
import type { Report } from "../src/check.ts";
import { McpClient } from "../src/client.ts";
import { readCalls } from "../src/cli.ts";
import { diffTools, worst } from "../src/diff.ts";
import { markdown } from "../src/report.ts";
import type { Json, RecordedCall } from "../src/types.ts";
import { CASES } from "./cases.ts";
import type { Case } from "./cases.ts";
import { pick, rng, STATUSES, TICKETS, USERS } from "./tickets.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const NODE = process.execPath;
const SERVER = join(HERE, "server.ts");
const CLI = join(HERE, "..", "src", "cli.ts");

export function server(name: string): string {
  return `"${NODE}" "${SERVER}" --case ${name}`;
}

const QUERIES = ["refund", "login password", "csv export", "card declined", "duplicate charge", "webhook", "tax invoice",
  "upload crash", "receipt", "two factor code", "plan downgrade", "address", "mobile app", "api"];
const NEW_TITLES = ["Customer cannot update billing email", "Refund issued twice", "Login link expired", "Report export is empty",
  "Charge shows in the wrong currency", "App logs out every few minutes"];

// What agents asked the server, as a list of tool calls. Weighted towards reading, as real traffic is.
export function traffic(n: number, seed: number): { tool: string; arguments: { [k: string]: Json } }[] {
  const r = rng(seed);
  const out: { tool: string; arguments: { [k: string]: Json } }[] = [];
  const tools = ["list_tickets", "get_ticket", "search_tickets", "create_ticket", "close_ticket", "export_csv", "get_user"];
  for (let i = 0; i < n; i++) {
    const tool = pick(r, tools, [25, 30, 12, 9, 4, 5, 15]);
    const args: { [k: string]: Json } = {};
    if (tool === "list_tickets") {
      if (r() < 0.4) args.status = pick(r, STATUSES, [50, 20, 30]);
      if (r() < 0.3) args.assignee = pick(r, USERS).email;
      if (r() < 0.45) args.limit = pick(r, [5, 10, 20, 25, 50, 75, 100]);
    } else if (tool === "get_ticket") {
      args.id = r() < 0.9 ? pick(r, TICKETS).id : `T-${9000 + Math.floor(r() * 900)}`;
    } else if (tool === "search_tickets") {
      args.query = pick(r, QUERIES);
      if (r() < 0.5) args.limit = pick(r, [3, 5, 10, 20]);
    } else if (tool === "create_ticket") {
      args.title = pick(r, NEW_TITLES);
      if (r() < 0.8) args.priority = pick(r, ["normal", "high", "urgent"], [55, 30, 15]);
      if (r() < 0.4) args.assignee = pick(r, USERS).email;
    } else if (tool === "close_ticket") {
      args.id = pick(r, TICKETS).id;
      if (r() < 0.5) args.reason = "Resolved with the customer.";
    } else if (tool === "export_csv") {
      if (r() < 0.6) args.status = pick(r, STATUSES);
    } else {
      args.email = r() < 0.95 ? pick(r, USERS).email : "sam.lee@example.com";
    }
    out.push({ tool, arguments: args });
  }
  return out;
}

export async function recordTraffic(path: string, n: number, seed: number): Promise<void> {
  const client = await McpClient.connect(`"${NODE}" "${CLI}" record --out "${path}" -- "${NODE}" "${SERVER}" --case base`);
  try {
    for (const call of traffic(n, seed)) await client.callTool(call.tool, call.arguments);
  } finally {
    await client.close();
  }
}

export interface Scored {
  c: Case;
  truth: Set<number>;
  schemaOnly: string;
  report: Report;
  withoutNoise: number; // calls flagged when replay doesn't learn the noise
  missed: number;
  extra: number;
}

export async function score(c: Case, calls: RecordedCall[]): Promise<Scored> {
  const [before, after] = await Promise.all([McpClient.connect(server("base")), McpClient.connect(server(c.name))]);
  try {
    const [oldTools, newTools] = await Promise.all([before.listTools(), after.listTools()]);
    const options = { enabled: true, also: [], maxPerTool: 100_000, timeoutMs: 10_000, noise: true };
    const base = { oldTools, newTools, calls, oldClient: before, newClient: after, oldLabel: "1.0.0", newLabel: "1.1.0" };
    const report = await runCheck({ ...base, replay: options });
    const raw = await runCheck({ ...base, replay: { ...options, noise: false } });
    const truth = new Set(calls.map((_, i) => i).filter((i) => c.breaks(calls[i])));
    return {
      c, truth, report,
      schemaOnly: worst(diffTools(oldTools, newTools)),
      withoutNoise: [...raw.affected].filter((i) => !truth.has(i)).length,
      missed: [...truth].filter((i) => !report.affected.has(i)).length,
      extra: [...report.affected].filter((i) => !truth.has(i)).length,
    };
  } finally {
    await Promise.all([before.close(), after.close()]);
  }
}

function says(s: Scored): string {
  const r = s.report;
  const parts = [`${r.affected.size} broken`];
  if (r.lint.some((i) => i.level === "review")) parts.push("review");
  else if (!r.affected.size && r.schema.some((row) => row.finding.severity === "breaking")) parts.push("contract change only");
  else if (!r.affected.size && r.schema.length) parts.push("warning");
  return parts.join("; ");
}

export function table(results: Scored[], calls: RecordedCall[], seed: number, seconds: number): string {
  const lines = [
    "# mcp-ci benchmark",
    "",
    `${calls.length} recorded calls of simulated agent traffic (seed ${seed}) against version 1.0.0 of a made-up support-desk server,`,
    `checked against ${results.length} second versions. Reproduce with \`npm run bench\` (${Math.round(seconds)} seconds here).`,
    "",
    "*Schema diff alone* is mcp-ci's own schema rules with no recorded calls and no replay (other schema-diff tools have rules of their own).",
    "*Calls really broken* comes from each case's definition in [bench/cases.ts](../bench/cases.ts), worked out from the data, not from mcp-ci.",
    "",
    "| Case | What changed | Calls really broken | Schema diff alone | mcp-ci | Exact | Replay without the noise filter |",
    "|---|---|---:|---|---|:---:|---:|",
  ];
  for (const s of results) {
    const exact = s.missed === 0 && s.extra === 0 ? "yes" : `no (${s.missed} missed, ${s.extra} extra)`;
    lines.push(`| ${s.c.name} | ${s.c.about} | ${s.truth.size} | ${s.schemaOnly} | ${says(s)} | ${exact} | ${s.withoutNoise} wrongly flagged |`);
  }
  const alarm = results.filter((s) => s.schemaOnly === "breaking" && s.truth.size === 0);
  const silent = results.filter((s) => s.schemaOnly !== "breaking" && s.truth.size > 0);
  const exact = results.filter((s) => s.missed === 0 && s.extra === 0).length;
  lines.push(
    "",
    `- Schema diff alone called ${alarm.length} change(s) breaking that no recorded call was affected by: ${alarm.map((s) => s.c.name).join(", ") || "none"}.`,
    `- It called ${silent.length} change(s) safe or only a warning that broke ${silent.reduce((n, s) => n + s.truth.size, 0)} recorded calls: ${silent.map((s) => `${s.c.name} (${s.truth.size})`).join(", ") || "none"}.`,
    `- mcp-ci named exactly the broken calls in ${exact} of ${results.length} cases (${results.reduce((n, s) => n + s.missed, 0)} missed, ${results.reduce((n, s) => n + s.extra, 0)} wrongly flagged in all).`,
    `- Without the noise filter, replay would have flagged ${results.reduce((n, s) => n + s.withoutNoise, 0)} unbroken calls across the cases, because timestamps and request ids differ on every call.`,
  );
  return lines.join("\n") + "\n";
}

if (import.meta.main ?? process.argv[1]?.replace(/\\/g, "/").endsWith("/run.ts")) {
  const { values } = parseArgs({
    options: {
      calls: { type: "string", default: "400" },
      seed: { type: "string", default: "7" },
      out: { type: "string" },
      example: { type: "string" },
      keep: { type: "string" },
      "record-only": { type: "boolean", default: false },
    },
  });
  const started = performance.now();
  const dir = mkdtempSync(join(tmpdir(), "mcp-ci-bench-"));
  const path = values.keep ?? join(dir, "calls.jsonl");
  try {
    rmSync(path, { force: true });
    await recordTraffic(path, Number(values.calls), Number(values.seed));
    if (values["record-only"]) {
      process.stdout.write(`recorded ${values.calls} calls to ${path}\n`);
    } else {
      const calls = readCalls(path);
      const results: Scored[] = [];
      for (const c of CASES) {
        const s = await score(c, calls);
        results.push(s);
        process.stdout.write(`${c.name.padEnd(28)} truth ${String(s.truth.size).padStart(3)}  mcp-ci ${String(s.report.affected.size).padStart(3)}  schema-only ${s.schemaOnly}\n`);
      }
      const doc = table(results, calls, Number(values.seed), (performance.now() - started) / 1000);
      process.stdout.write("\n" + doc.split("\n").filter((l) => l.startsWith("- ")).join("\n") + "\n");
      if (values.out) writeFileSync(values.out, doc);
      if (values.example) {
        const mixed = results.find((s) => s.c.name === "mixed-release")!;
        writeFileSync(values.example, markdown(mixed.report));
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
