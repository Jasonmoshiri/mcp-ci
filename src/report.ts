// Render a check as a pull-request comment (Markdown), as terminal text, or as JSON.

import type { Report } from "./check.ts";

export const MARKER = "<!-- mcp-ci -->";

function n(x: number): string {
  return x.toLocaleString("en-US");
}

function plural(x: number, one: string, many = one + "s"): string {
  return `${n(x)} ${x === 1 ? one : many}`;
}

export function headline(r: Report): string {
  switch (r.verdict) {
    case "breaks": return `breaks ${n(r.affected.size)} of ${plural(r.checked, "recorded call")}`;
    case "review": return "a description change needs review";
    case "contract": return r.recorded
      ? `breaking schema changes, but none of the ${plural(r.checked, "recorded call")} is affected`
      : "breaking schema changes (no recorded calls to measure them against)";
    case "warning": return r.recorded ? `no recorded call breaks; ${plural(r.schema.length + r.lint.length, "warning")}` : `${plural(r.schema.length + r.lint.length, "warning")}`;
    default: return "no breaking changes";
  }
}

function tokens(r: Report): string {
  const d = r.after.tokens - r.before.tokens;
  return d ? ` (${d > 0 ? "+" : "−"}${n(Math.abs(d))})` : "";
}

function usage(row: Report["schema"][number], recorded: number): string {
  const f = row.finding;
  if (!recorded) return "";
  if (row.replayed && row.replayed.calls) {
    const { calls, failing, differing } = row.replayed;
    if (f.side === "output") {
      return differing ? `${n(calls)} replayed; ${n(differing)} answered differently` : `${n(calls)} replayed; all answered the same`;
    }
    const lead = touchedText(f, calls);
    if (f.touch === "rejected") return failing ? `${lead}; replayed: ${n(failing)} now fail` : `${lead}; replayed: the server still accepts them`;
    return differing ? `${lead}; replayed: ${n(differing)} answered differently` : `${lead}; replayed: all answered the same`;
  }
  if (f.touch === "none" || f.touch === "tool") {
    return row.toolCalls ? `${plural(row.toolCalls, "recorded call")} to this tool` : "no recorded calls to this tool";
  }
  return row.touched ? touchedText(f, row.touched) : "no recorded call touches it";
}

function touchedText(f: Report["schema"][number]["finding"], count: number): string {
  if (f.kind === "param-required" || f.kind === "now-required") return `${n(count)} don't send it`;
  if (f.touch === "absent") return `${n(count)} leave it out`;
  if (f.touch === "present") return `${n(count)} send it`;
  return `${n(count)} would fail the new schema`;
}

function cell(text: string): string {
  return text.replace(/\|/g, "\\|").replace(/\n/g, " ");
}

export function markdown(r: Report): string {
  const out: string[] = [MARKER, `## mcp-ci: ${headline(r)}`, ""];
  out.push("| | Tools | Tool list size |", "|---|---:|---:|");
  out.push(`| Before (${cell(r.before.label)}) | ${r.before.tools} | ≈${n(r.before.tokens)} tokens |`);
  out.push(`| After (${cell(r.after.label)}) | ${r.after.tools} | ≈${n(r.after.tokens)} tokens${tokens(r)} |`, "");

  if (r.breaks.length) {
    out.push("### Recorded calls that break", "", "| Tool | What changed | Calls | How we know |", "|---|---|---:|---|");
    for (const b of r.breaks) {
      const how = b.how === "replayed" ? "replayed on both versions" : "arguments checked against the new schema";
      const example = b.example ? ` (e.g. ${cell(b.example)})` : "";
      out.push(`| \`${b.tool}\` | ${cell(b.change)}${example} | ${n(b.calls.size)} of ${n(b.of)} | ${how} |`);
    }
    out.push("");
  }
  if (r.schema.length) {
    out.push("### Schema changes", "", "| Tool | Change | Severity | Recorded calls |", "|---|---|---|---|");
    for (const row of r.schema) {
      out.push(`| \`${row.finding.tool}\` | ${cell(row.finding.message)} | ${row.finding.severity} | ${usage(row, r.recorded) || "—"} |`);
    }
    out.push("");
  }
  if (r.lint.length) {
    out.push("### Descriptions", "");
    for (const i of r.lint) out.push(`- **${i.level}** \`${i.tool}\`: ${i.message}`);
    out.push("");
  }
  if (r.safe.length) {
    out.push(`<details><summary>Other changes (${r.safe.length})</summary>`, "");
    for (const f of r.safe) out.push(`- \`${f.tool}\`: ${f.message}`);
    out.push("", "</details>", "");
  }
  out.push("<details><summary>How this was checked</summary>", "");
  out.push(...method(r).map((line) => `- ${line}`));
  out.push("", "</details>");
  return out.join("\n") + "\n";
}

function method(r: Report): string[] {
  const lines: string[] = [];
  if (!r.recorded) {
    lines.push("No recorded calls were given, so only the schemas were compared. Record real calls with `mcp-ci record` to see which of them a change breaks.");
  } else {
    lines.push(`${plural(r.recorded, "recorded call")}${r.checked < r.recorded ? `; ${n(r.recorded - r.checked)} were already invalid under the old schema and are left out` : ""}.`);
  }
  const rep = r.replay;
  if (rep) {
    const tools = [...rep.covered.entries()].map(([t, c]) => `\`${t}\` (${n(c)})`).join(", ");
    lines.push(`Replayed on both versions${rep.distinct ? `, ${plural(rep.distinct, "distinct call")}` : ""}: ${tools || "none"}.`);
    const noise = [...rep.noise.entries()].map(([t, p]) => `${p.map((x) => `\`${x || "(whole answer)"}\``).join(", ")} in \`${t}\``);
    if (noise.length) lines.push(`Left out as noise, because they differed between two identical calls: ${noise.join("; ")}.`);
    if (rep.notReplayed) lines.push(`${plural(rep.notReplayed, "recorded call")} over the per-tool replay limit were checked against the schema only.`);
    if (rep.stopped) lines.push(`Replay stopped early: ${rep.stopped}.`);
  }
  const skipped = r.notReplayed.filter((s) => s.why !== "replay off");
  if (skipped.length) lines.push(`Never called (${skipped[0].why.replace(", so never called", "")}): ${skipped.map((s) => `\`${s.tool}\``).join(", ")}. Their recorded arguments were checked against the new schema.`);
  if (r.lintBefore) lines.push(`${plural(r.lintBefore, "description issue")} already in the old version ${r.lintBefore === 1 ? "is" : "are"} not repeated here.`);
  lines.push("Tool list size is approximate (about 4 characters per token); every request that offers these tools to a model pays it.");
  return lines;
}

export function text(r: Report): string {
  const out: string[] = [`mcp-ci: ${headline(r)}`];
  out.push(`  tools ${r.before.tools} -> ${r.after.tools}, tool list ≈${n(r.before.tokens)} -> ≈${n(r.after.tokens)} tokens`);
  if (r.breaks.length) {
    out.push("", "recorded calls that break:");
    for (const b of r.breaks) {
      out.push(`  ${b.tool}: ${b.change.replace(/`/g, "")} — ${n(b.calls.size)} of ${n(b.of)} (${b.how === "replayed" ? "replayed" : "schema"})`);
      if (b.example) out.push(`      e.g. ${b.example}`);
    }
  }
  if (r.schema.length) {
    out.push("", "schema changes:");
    for (const row of r.schema) {
      const u = usage(row, r.recorded);
      out.push(`  ${row.finding.severity.padEnd(8)} ${row.finding.tool}: ${row.finding.message.replace(/`/g, "")}${u ? ` [${u}]` : ""}`);
    }
  }
  if (r.lint.length) {
    out.push("", "descriptions:");
    for (const i of r.lint) out.push(`  ${i.level.padEnd(8)} ${i.tool}: ${i.message.replace(/`/g, "")}`);
  }
  if (r.safe.length) out.push("", `${plural(r.safe.length, "other change")} (safe): ${r.safe.map((f) => `${f.tool}: ${f.message.replace(/`/g, "")}`).join("; ")}`);
  return out.join("\n") + "\n";
}

export function json(r: Report): string {
  return JSON.stringify({
    verdict: r.verdict,
    headline: headline(r),
    before: r.before,
    after: r.after,
    recorded: r.recorded,
    checked: r.checked,
    affected: r.affected.size,
    breaks: r.breaks.map((b) => ({ tool: b.tool, change: b.change, calls: b.calls.size, of: b.of, how: b.how, example: b.example })),
    schema: r.schema.map((row) => ({ ...row.finding, touched: row.touched, toolCalls: row.toolCalls, replayed: row.replayed })),
    safe: r.safe,
    descriptions: r.lint,
    replay: r.replay && {
      covered: Object.fromEntries(r.replay.covered),
      distinct: r.replay.distinct,
      noise: Object.fromEntries(r.replay.noise),
      stopped: r.replay.stopped,
    },
  }, null, 2) + "\n";
}
