// Count which recorded calls each schema change touches, without calling anything: the arguments of
// every recorded call are checked against the old and the new input schema.

import type { Finding } from "./diff.ts";
import { validate } from "./schema.ts";
import type { Json, RecordedCall, Tool } from "./types.ts";

export interface StaticImpact {
  touched: Map<Finding, Set<number>>; // finding -> indexes of recorded calls it touches
  rejected: Set<number>; // calls the new schema rejects
  unexplained: Map<string, Set<number>>; // tool -> rejected calls no finding explains
  alreadyInvalid: Set<number>; // calls the old schema already rejected (left out of every count)
}

export function pattern(path: string): string {
  return path.replace(/\[\d+\]/g, "[]");
}

function tokens(path: string): string[] {
  return path.split(/\.|(?=\[\])/).flatMap((t) => (t.startsWith("[]") ? ["[]", t.slice(2)].filter(Boolean) : [t])).filter(Boolean);
}

export function hasPath(value: Json | undefined, path: string): boolean {
  const walk = (v: Json | undefined, rest: string[]): boolean => {
    if (!rest.length) return v !== undefined;
    const [head, ...tail] = rest;
    if (head === "[]") return Array.isArray(v) && v.some((item) => walk(item, tail));
    if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
    return head in v && walk(v[head], tail);
  };
  return walk(value, tokens(path));
}

function covers(findingPath: string, problemPath: string): boolean {
  return findingPath === "" || problemPath === findingPath ||
    problemPath.startsWith(findingPath + ".") || problemPath.startsWith(findingPath + "[");
}

export function staticImpact(findings: Finding[], calls: RecordedCall[], oldTools: Tool[], newTools: Tool[]): StaticImpact {
  const oldBy = new Map(oldTools.map((t) => [t.name, t]));
  const newBy = new Map(newTools.map((t) => [t.name, t]));
  const byTool = new Map<string, Finding[]>();
  for (const f of findings) byTool.set(f.tool, [...(byTool.get(f.tool) ?? []), f]);
  const result: StaticImpact = {
    touched: new Map(findings.map((f) => [f, new Set<number>()])),
    rejected: new Set(),
    unexplained: new Map(),
    alreadyInvalid: new Set(),
  };

  calls.forEach((call, i) => {
    const oldTool = oldBy.get(call.tool);
    if (oldTool && validate(oldTool.inputSchema ?? true, call.arguments).length) {
      result.alreadyInvalid.add(i);
      return;
    }
    const mine = byTool.get(call.tool) ?? [];
    for (const f of mine) {
      if (f.touch === "tool" ||
        (f.touch === "present" && hasPath(call.arguments, f.path)) ||
        (f.touch === "absent" && !hasPath(call.arguments, f.path))) {
        result.touched.get(f)!.add(i);
      }
    }
    const newTool = newBy.get(call.tool);
    if (!newTool) return;
    const problems = validate(newTool.inputSchema ?? true, call.arguments);
    if (!problems.length) return;
    result.rejected.add(i);
    const candidates = mine.filter((f) => f.touch === "rejected");
    for (const p of problems) {
      const at = pattern(p.path);
      const best = candidates.filter((f) => covers(f.path, at)).sort((a, b) => b.path.length - a.path.length)[0];
      if (best) result.touched.get(best)!.add(i);
      else result.unexplained.set(call.tool, (result.unexplained.get(call.tool) ?? new Set()).add(i));
    }
  });
  return result;
}
