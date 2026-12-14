// Replay recorded calls of read-only tools against the old and the new version and compare what comes
// back. Each version answers every call twice: anything that differs between two identical calls
// (timestamps, request ids, random order) is noise, and is left out of the comparison.

import type { McpClient } from "./client.ts";
import { ConnectError } from "./client.ts";
import { equal } from "./schema.ts";
import type { Json, Outcome, RecordedCall } from "./types.ts";

export type ChangeKind =
  | "now-fails" | "removed" | "renamed" | "type" | "length" | "value" | "text" // break a reader
  | "added" | "now-works" | "error-changed"; // don't

export const BREAKING_KINDS = new Set<ChangeKind>(["now-fails", "removed", "renamed", "type", "length", "value", "text"]);

export interface Change {
  tool: string;
  kind: ChangeKind;
  path: string;
  detail: string;
  calls: Set<number>;
  example?: string;
}

export interface ReplayOptions {
  tools: Set<string>; // the tools that may be called
  maxPerTool: number; // distinct argument sets replayed per tool
  timeoutMs: number;
  noise: boolean; // answer each call twice per version to learn what is noise
  gapMs?: number; // pause between the two rounds (default 1.1 s, so whole-second timestamps change)
}

export interface ReplayReport {
  covered: Map<string, number>; // tool -> recorded calls replayed
  coveredCalls: Set<number>; // indexes of the recorded calls replayed
  distinct: number; // distinct calls sent to each version
  notReplayed: number; // recorded calls of replayable tools left out by the cap
  changes: Change[];
  affected: Set<number>;
  noise: Map<string, string[]>; // tool -> paths ignored as noise
  stopped?: string;
}

type View =
  | { kind: "ok"; value: Json }
  | { kind: "tool-error"; message: string }
  | { kind: "rpc-error"; code: number; message: string };

function textOf(content: { type: string; text?: string }[] | undefined): string[] {
  return (content ?? []).filter((c) => c.type === "text").map((c) => c.text ?? "");
}

export function view(outcome: Outcome): View {
  if (!outcome.ok) return { kind: "rpc-error", code: outcome.code, message: outcome.message };
  const r = outcome.result;
  if (r.isError) return { kind: "tool-error", message: textOf(r.content).join("\n") };
  if (r.structuredContent !== undefined) return { kind: "ok", value: r.structuredContent };
  const texts = textOf(r.content);
  if (texts.length === 1) {
    try {
      return { kind: "ok", value: JSON.parse(texts[0]) };
    } catch { /* plain text */ }
  }
  if (texts.length) return { kind: "ok", value: texts.join("\n") };
  return { kind: "ok", value: (r.content ?? []) as Json };
}

interface Diff {
  path: string;
  kind: "removed" | "added" | "type" | "value" | "length";
  a?: Json;
  b?: Json;
}

function shape(v: Json | undefined): string {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  return typeof v;
}

function child(path: string, key: string): string {
  return path ? `${path}.${key}` : key;
}

export function diffJson(a: Json, b: Json, path = "", out: Diff[] = []): Diff[] {
  if (shape(a) !== shape(b)) {
    out.push({ path, kind: "type", a, b });
  } else if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) out.push({ path, kind: "length", a: a.length, b: b.length });
    for (let i = 0; i < Math.min(a.length, b.length); i++) diffJson(a[i], b[i], `${path}[]`, out);
  } else if (a && b && typeof a === "object" && typeof b === "object") {
    const ao = a as { [k: string]: Json }, bo = b as { [k: string]: Json };
    for (const k of Object.keys(ao)) {
      if (!(k in bo)) out.push({ path: child(path, k), kind: "removed", a: ao[k] });
      else diffJson(ao[k], bo[k], child(path, k), out);
    }
    for (const k of Object.keys(bo)) if (!(k in ao)) out.push({ path: child(path, k), kind: "added", b: bo[k] });
  } else if (a !== b) {
    out.push({ path, kind: "value", a, b });
  }
  return out;
}

function under(path: string, prefixes: Set<string>): boolean {
  for (const p of prefixes) {
    if (p === "" || path === p || path.startsWith(p + ".") || path.startsWith(p + "[")) return true;
  }
  return false;
}

function parent(path: string): string {
  const cut = Math.max(path.lastIndexOf("."), path.lastIndexOf("["));
  return cut < 0 ? "" : path.slice(0, cut);
}

function leaf(path: string): string {
  return path.slice(Math.max(path.lastIndexOf(".") + 1, 0));
}

function canonical(v: Json): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object") {
    return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical((v as { [k: string]: Json })[k])}`).join(",")}}`;
  }
  return JSON.stringify(v);
}

function brief(v: unknown): string {
  const s = typeof v === "string" ? v : JSON.stringify(v);
  return s.length > 80 ? s.slice(0, 77) + "..." : s;
}

interface Runs {
  tool: string;
  args: { [k: string]: Json };
  indexes: number[];
  old: View[]; // first entry may be the recorded answer
  new: View[];
}

export async function replay(calls: RecordedCall[], oldClient: McpClient | null, newClient: McpClient, options: ReplayOptions): Promise<ReplayReport> {
  const report: ReplayReport = { covered: new Map(), coveredCalls: new Set(), distinct: 0, notReplayed: 0, changes: [], affected: new Set(), noise: new Map() };

  // Group identical calls, so each distinct argument set is sent once (well, twice) per version.
  const groups = new Map<string, Runs>();
  const perTool = new Map<string, number>();
  calls.forEach((call, i) => {
    if (!options.tools.has(call.tool)) return;
    if (!oldClient && !call.outcome) return; // nothing to compare with
    const key = `${call.tool} ${canonical(call.arguments)}`;
    const g = groups.get(key);
    if (g) return void g.indexes.push(i);
    if ((perTool.get(call.tool) ?? 0) >= options.maxPerTool) return void report.notReplayed++;
    perTool.set(call.tool, (perTool.get(call.tool) ?? 0) + 1);
    groups.set(key, { tool: call.tool, args: call.arguments, indexes: [i], old: oldClient ? [] : [view(call.outcome!)], new: [] });
  });

  // Round one sends every call to both versions at the same moment. Round two repeats them all after
  // the clock has moved on by more than a second, so a timestamp in the answers differs between the
  // rounds even when the server only stamps whole seconds, and is learned as noise.
  const rounds = options.noise ? 2 : 1;
  try {
    for (let r = 0; r < rounds; r++) {
      if (r > 0) await new Promise((done) => setTimeout(done, options.gapMs ?? 1100));
      for (const g of groups.values()) {
        const [o, n] = await Promise.all([
          oldClient ? oldClient.callTool(g.tool, g.args, options.timeoutMs) : Promise.resolve(null),
          newClient.callTool(g.tool, g.args, options.timeoutMs),
        ]);
        if (o) g.old.push(view(o));
        g.new.push(view(n));
        if (r > 0) continue;
        report.distinct++;
        for (const i of g.indexes) report.coveredCalls.add(i);
        report.covered.set(g.tool, (report.covered.get(g.tool) ?? 0) + g.indexes.length);
      }
    }
  } catch (err) {
    if (!(err instanceof ConnectError)) throw err;
    report.stopped = err.message;
  }

  // Noise: every path that differs between two answers to the same call, per tool.
  const noise = new Map<string, Set<string>>();
  for (const g of groups.values()) {
    const set = noise.get(g.tool) ?? new Set<string>();
    noise.set(g.tool, set);
    for (const runs of [g.old, g.new]) {
      if (runs.length < 2 || runs[0].kind !== "ok" || runs[1].kind !== "ok") continue;
      for (const d of diffJson(runs[0].value, runs[1].value)) set.add(d.path);
    }
  }
  for (const [tool, set] of noise) if (set.size) report.noise.set(tool, [...set].sort());

  const changes = new Map<string, Change>();
  const note = (g: Runs, kind: ChangeKind, path: string, detail: string, example?: string) => {
    const key = `${g.tool}\u0000${kind}\u0000${path}\u0000${detail}`;
    const c = changes.get(key) ?? { tool: g.tool, kind, path, detail, calls: new Set<number>(), example };
    changes.set(key, c);
    for (const i of g.indexes) {
      c.calls.add(i);
      if (BREAKING_KINDS.has(kind)) report.affected.add(i);
    }
  };

  for (const g of groups.values()) {
    if (!g.old.length || !g.new.length) continue;
    const before = g.old[0], after = g.new[0];
    if (before.kind === "ok" && after.kind !== "ok") {
      note(g, "now-fails", "", after.kind === "rpc-error" ? `protocol error ${after.code}` : "tool error", after.message);
      continue;
    }
    if (before.kind !== "ok" && after.kind === "ok") {
      note(g, "now-works", "", "an error before, a result now");
      continue;
    }
    if (before.kind !== "ok" && after.kind !== "ok") {
      if (before.kind !== after.kind) note(g, "error-changed", "", `${before.kind} became ${after.kind}`);
      continue;
    }
    if (before.kind !== "ok" || after.kind !== "ok") continue;
    const ignore = noise.get(g.tool) ?? new Set<string>();
    if (typeof before.value === "string" && typeof after.value === "string") {
      if (before.value !== after.value && !ignore.has("")) note(g, "text", "", "text answer changed");
      continue;
    }
    const diffs = diffJson(before.value, after.value).filter((d) => !under(d.path, ignore));
    const removed = diffs.filter((d) => d.kind === "removed");
    const added = diffs.filter((d) => d.kind === "added");
    const paired = new Set<Diff>();
    for (const r of removed) {
      const twin = added.find((a) => !paired.has(a) && parent(a.path) === parent(r.path) && equal(a.b, r.a));
      if (twin) {
        paired.add(twin).add(r);
        note(g, "renamed", r.path, `renamed to \`${leaf(twin.path)}\``);
      }
    }
    const seen = new Set<string>();
    for (const d of diffs) {
      if (paired.has(d)) continue;
      const once = `${d.kind} ${d.path}`;
      if (seen.has(once)) continue;
      seen.add(once);
      if (d.kind === "removed") note(g, "removed", d.path, "missing");
      else if (d.kind === "added") note(g, "added", d.path, "new");
      else if (d.kind === "type") note(g, "type", d.path, `${shape(d.a)} became ${shape(d.b)}`, `${brief(d.a)} → ${brief(d.b)}`);
      else if (d.kind === "length") note(g, "length", d.path, (d.b as number) < (d.a as number) ? "fewer items" : "more items", `${d.a} → ${d.b} items`);
      else note(g, "value", d.path, "different values", `${brief(d.a)} → ${brief(d.b)}`);
    }
  }
  report.changes = [...changes.values()].sort((a, b) => b.calls.size - a.calls.size || a.tool.localeCompare(b.tool));
  return report;
}
