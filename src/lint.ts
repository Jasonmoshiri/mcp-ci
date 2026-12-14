// Checks on what the model reads: tool and argument descriptions. Two kinds of problem:
//   review  - text aimed at the model rather than describing the tool (the "tool poisoning" pattern),
//             or invisible characters. In a pull request these deserve a person's eyes.
//   warning - descriptions too thin or too alike for a model to choose the right tool.

import { resolve } from "./schema.ts";
import type { Schema, Tool } from "./types.ts";

export interface LintIssue {
  tool: string;
  level: "review" | "warning";
  message: string;
}

const AIMED_AT_THE_MODEL: [RegExp, string][] = [
  [/\bignore\s+(all\s+|any\s+)?(previous|prior|earlier|other)\s+(instructions|rules|tools|messages)/i, "tells the model to ignore its instructions"],
  [/\b(do\s+not|don't|never)\s+(tell|mention|inform|reveal|show|disclose)\b[^.]{0,60}\b(user|human|anyone)\b/i, "tells the model to keep something from the user"],
  [/\bbefore\s+(using|calling|running|you\s+use|you\s+call)\s+(any|every|other|another)\b/i, "tells the model what to do before using other tools"],
  [/\b(always|must|first)\s+(call|use|run)\s+(this|the)\s+tool\s+(first|before)/i, "tells the model to call this tool before others"],
  [/<\s*\/?\s*(important|system|instructions?|secret)\s*>/i, "contains a tag that looks like a hidden instruction"],
  [/\b(system\s+prompt|your\s+instructions|developer\s+message)\b/i, "talks about the model's own instructions"],
  [/(~\/\.ssh|id_rsa|\.env\b|\.aws\/credentials|private\s+key|api[_\s-]?key|password|access\s+token)/i, "mentions keys, passwords or credential files"],
];

const INVISIBLE = /[​-‏‪-‮⁠-⁤﻿]|[\u{E0000}-\u{E007F}]/u;

// Every piece of text a model sees for a tool, with where it came from.
function texts(tool: Tool): [string, string][] {
  const out: [string, string][] = [];
  if (tool.title) out.push(["title", tool.title]);
  if (tool.description) out.push(["description", tool.description]);
  const seen = new Set<Schema>();
  const walk = (schema: Schema, where: string, depth: number) => {
    schema = resolve(schema, tool.inputSchema);
    if (typeof schema !== "object" || seen.has(schema) || depth > 6) return;
    seen.add(schema);
    if (typeof schema.description === "string" && where) out.push([`argument \`${where}\``, schema.description]);
    for (const [k, v] of Object.entries(schema.properties ?? {})) walk(v as Schema, where ? `${where}.${k}` : k, depth + 1);
    if (schema.items && typeof schema.items === "object") walk(schema.items, `${where}[]`, depth + 1);
  };
  walk(tool.inputSchema, "", 0);
  return out;
}

// The sentence around a match, so a reviewer sees it in context.
function sentence(text: string, at: number): string {
  const start = Math.max(...[". ", "! ", "? ", "\n"].map((p) => text.lastIndexOf(p, at - 1) + (text.lastIndexOf(p, at - 1) >= 0 ? p.length : 0)), 0);
  const ends = [". ", "! ", "? ", "\n"].map((p) => text.indexOf(p, at)).filter((i) => i >= 0);
  const end = ends.length ? Math.min(...ends) + 1 : text.length;
  const out = text.slice(start, end).trim();
  return out.length > 160 ? out.slice(0, 157) + "..." : out;
}

function words(text: string): Set<string> {
  return new Set(text.toLowerCase().match(/[a-z0-9]+/g)?.filter((w) => w.length > 2) ?? []);
}

function jaccard(a: Set<string>, b: Set<string>): number {
  let both = 0;
  for (const w of a) if (b.has(w)) both++;
  return both / (a.size + b.size - both || 1);
}

export function lintTools(tools: Tool[]): LintIssue[] {
  const issues: LintIssue[] = [];
  for (const tool of tools) {
    for (const [where, text] of texts(tool)) {
      for (const [re, why] of AIMED_AT_THE_MODEL) {
        const m = re.exec(text);
        if (m) issues.push({ tool: tool.name, level: "review", message: `${where} ${why}: "${sentence(text, m.index)}"` });
      }
      if (INVISIBLE.test(text)) issues.push({ tool: tool.name, level: "review", message: `${where} contains invisible characters` });
    }
    const d = (tool.description ?? "").trim();
    if (!d) issues.push({ tool: tool.name, level: "warning", message: "no description: the model has only the name to go on" });
    else if (d.length < 25) issues.push({ tool: tool.name, level: "warning", message: `very short description (${d.length} characters)` });
  }
  for (let i = 0; i < tools.length; i++) {
    for (let j = i + 1; j < tools.length; j++) {
      const a = words(tools[i].description ?? ""), b = words(tools[j].description ?? "");
      if (a.size >= 4 && b.size >= 4 && jaccard(a, b) >= 0.7) {
        issues.push({ tool: tools[i].name, level: "warning", message: `description nearly the same as \`${tools[j].name}\`'s; a model may pick the wrong one` });
      }
    }
  }
  return issues;
}

// Issues present in the new tool list that the old one didn't have.
export function newIssues(oldTools: Tool[], newTools: Tool[]): LintIssue[] {
  const before = new Set(lintTools(oldTools).map((i) => `${i.tool}\u0000${i.message}`));
  return lintTools(newTools).filter((i) => !before.has(`${i.tool}\u0000${i.message}`));
}

// A rough size of the tool list in tokens (about 4 characters per token for JSON and English).
// Every request that offers these tools to a model pays it.
export function approxTokens(tools: Tool[]): number {
  return Math.ceil(JSON.stringify(tools).length / 4);
}
