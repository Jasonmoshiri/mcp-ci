// Put the pieces together: schema diff, the recorded calls it touches, replay of read-only tools,
// and description checks, into one report.

import type { McpClient } from "./client.ts";
import { diffTools, worst } from "./diff.ts";
import type { Finding } from "./diff.ts";
import { staticImpact } from "./impact.ts";
import { approxTokens, lintTools, newIssues } from "./lint.ts";
import type { LintIssue } from "./lint.ts";
import { BREAKING_KINDS, replay } from "./replay.ts";
import type { Change, ReplayReport } from "./replay.ts";
import type { RecordedCall, Tool } from "./types.ts";

export interface Break {
  tool: string;
  change: string;
  calls: Set<number>;
  of: number; // recorded calls of this tool that were checked this way
  how: "replayed" | "schema";
  example?: string;
}

export interface SchemaRow {
  finding: Finding;
  touched: number; // recorded calls the change touches, judged from their arguments
  toolCalls: number; // recorded calls of the tool
  replayed?: { calls: number; failing: number; differing: number };
}

export interface Report {
  before: { label: string; tools: number; tokens: number };
  after: { label: string; tools: number; tokens: number };
  recorded: number;
  checked: number; // recorded calls the old schema accepts
  breaks: Break[];
  affected: Set<number>;
  schema: SchemaRow[]; // breaking and warning findings, with usage
  safe: Finding[];
  lint: LintIssue[]; // new in this version
  lintBefore: number; // issues the old version already had
  replay?: ReplayReport;
  notReplayed: { tool: string; why: string }[];
  verdict: "breaks" | "review" | "contract" | "warning" | "clean";
}

export interface CheckInput {
  oldTools: Tool[];
  newTools: Tool[];
  oldLabel: string;
  newLabel: string;
  calls: RecordedCall[];
  oldClient?: McpClient | null;
  newClient?: McpClient | null;
  replay?: { enabled: boolean; also: string[]; maxPerTool: number; timeoutMs: number; noise: boolean; gapMs?: number };
}

function describe(c: Change): string {
  const where = c.path ? `\`${c.path}\`` : "the result";
  switch (c.kind) {
    case "now-fails": return `now fails (${c.detail})`;
    case "removed": return `${where} missing`;
    case "renamed": return `${where} ${c.detail}`;
    case "type": return `${where}: ${c.detail}`;
    case "length": return `${where}: ${c.detail}`;
    case "value": return `${where}: different values`;
    case "text": return "text answer changed";
    default: return `${where}: ${c.detail}`;
  }
}

export async function runCheck(input: CheckInput): Promise<Report> {
  const { oldTools, newTools, calls } = input;
  const findings = diffTools(oldTools, newTools);
  const impact = staticImpact(findings, calls, oldTools, newTools);
  const valid = calls.map((_, i) => i).filter((i) => !impact.alreadyInvalid.has(i));
  const perTool = new Map<string, number>();
  for (const i of valid) perTool.set(calls[i].tool, (perTool.get(calls[i].tool) ?? 0) + 1);

  // Which tools may be called again: marked read-only in both versions, or named by the user.
  const oldBy = new Map(oldTools.map((t) => [t.name, t]));
  const replayable = new Set<string>();
  const notReplayed: { tool: string; why: string }[] = [];
  const opts = input.replay;
  for (const tool of newTools) {
    if (!perTool.get(tool.name)) continue;
    const before = oldBy.get(tool.name);
    if (!before) continue;
    const readOnly = tool.annotations?.readOnlyHint === true && before.annotations?.readOnlyHint === true;
    if (!opts?.enabled || !input.newClient) notReplayed.push({ tool: tool.name, why: "replay off" });
    else if (readOnly || opts.also.includes(tool.name)) replayable.add(tool.name);
    else notReplayed.push({ tool: tool.name, why: "not marked read-only, so never called" });
  }

  let rep: ReplayReport | undefined;
  if (replayable.size && input.newClient && opts) {
    const validCalls = calls.map((c, i) => (impact.alreadyInvalid.has(i) ? { ...c, tool: "\u0000skip" } : c));
    rep = await replay(validCalls, input.oldClient ?? null, input.newClient, {
      tools: replayable, maxPerTool: opts.maxPerTool, timeoutMs: opts.timeoutMs, noise: opts.noise, gapMs: opts.gapMs,
    });
  }
  // Every recorded call of a replayed tool was answered by both versions (identical calls share one
  // answer), so for those the replay, not the schema, says whether anything changed.
  const replayedTools = new Set(rep ? [...rep.covered.keys()] : []);
  const coveredSet = new Set(rep?.coveredCalls ?? []);
  const coveredCalls = (tool: string) => valid.filter((i) => calls[i].tool === tool && coveredSet.has(i));
  const failing = new Set(rep?.changes.filter((c) => c.kind === "now-fails").flatMap((c) => [...c.calls]) ?? []);

  const breaks: Break[] = [];
  const affected = new Set<number>();
  if (rep) {
    for (const c of rep.changes) {
      if (!BREAKING_KINDS.has(c.kind)) continue;
      breaks.push({ tool: c.tool, change: describe(c), calls: c.calls, of: rep.covered.get(c.tool) ?? 0, how: "replayed", example: c.example });
      for (const i of c.calls) affected.add(i);
    }
  }
  const schema: SchemaRow[] = [];
  const safe: Finding[] = [];
  for (const f of findings) {
    if (f.severity === "safe") {
      safe.push(f);
      continue;
    }
    const touched = impact.touched.get(f) ?? new Set<number>();
    const row: SchemaRow = { finding: f, touched: touched.size, toolCalls: perTool.get(f.tool) ?? 0 };
    if (replayedTools.has(f.tool) && (f.side === "input" || f.side === "output")) {
      const pool = f.side === "output" ? coveredCalls(f.tool) : [...touched].filter((i) => coveredSet.has(i));
      row.replayed = {
        calls: pool.length,
        failing: pool.filter((i) => failing.has(i)).length,
        differing: pool.filter((i) => rep!.affected.has(i)).length,
      };
    }
    schema.push(row);
    // Schema breaks on tools that weren't replayed: the arguments are the evidence.
    if (f.severity === "breaking" && (f.touch === "rejected" || f.touch === "tool")) {
      const unconfirmed = new Set([...touched].filter((i) => !coveredSet.has(i)));
      if (unconfirmed.size) {
        breaks.push({ tool: f.tool, change: f.message, calls: unconfirmed, of: perTool.get(f.tool) ?? 0, how: "schema" });
        for (const i of unconfirmed) affected.add(i);
      }
    }
  }
  for (const [tool, set] of impact.unexplained) {
    const left = new Set([...set].filter((i) => !coveredSet.has(i) && !affected.has(i)));
    if (left.size) {
      breaks.push({ tool, change: "rejected by the new schema", calls: left, of: perTool.get(tool) ?? 0, how: "schema" });
      for (const i of left) affected.add(i);
    }
  }
  breaks.sort((a, b) => b.calls.size - a.calls.size || a.tool.localeCompare(b.tool));

  const lint = newIssues(oldTools, newTools);
  const lintBefore = lintTools(oldTools).length;
  const level = worst(findings);
  const verdict: Report["verdict"] = affected.size ? "breaks"
    : lint.some((i) => i.level === "review") ? "review"
    : level === "breaking" ? "contract"
    : level === "warning" || lint.length ? "warning"
    : "clean";

  return {
    before: { label: input.oldLabel, tools: oldTools.length, tokens: approxTokens(oldTools) },
    after: { label: input.newLabel, tools: newTools.length, tokens: approxTokens(newTools) },
    recorded: calls.length,
    checked: valid.length,
    breaks,
    affected,
    schema,
    safe,
    lint,
    lintBefore,
    replay: rep,
    notReplayed,
    verdict,
  };
}

export type FailOn = "used" | "breaking" | "never";

export function shouldFail(report: Report, failOn: FailOn): boolean {
  if (failOn === "never") return false;
  if (report.affected.size || report.lint.some((i) => i.level === "review")) return true;
  const contract = report.schema.some((r) => r.finding.severity === "breaking");
  return contract && (failOn === "breaking" || report.recorded === 0);
}
