// Compare two versions of a server's tool list, the way most schema-diff tools do. Arguments are
// what clients send, so anything that accepts less is breaking; results are what clients read, so
// anything that returns more kinds of thing (or drops a field) is breaking.
//
// Each finding also says which recorded calls it touches (see `touch`), so impact.ts can count them.

import { equal, join, resolve, types } from "./schema.ts";
import type { Schema, Tool } from "./types.ts";

export type Severity = "breaking" | "warning" | "safe";
export type Side = "tool" | "input" | "output" | "annotations" | "description";

export interface Finding {
  tool: string;
  side: Side;
  path: string;
  kind: string;
  severity: Severity;
  message: string;
  // How a recorded call is touched:
  //   rejected: the call fails the new input schema at this path
  //   present:  the call sends this argument
  //   absent:   the call leaves this argument out
  //   tool:     every call to the tool
  //   none:     can't be told from the arguments
  touch: "rejected" | "present" | "absent" | "tool" | "none";
}

// deno-lint-ignore no-explicit-any
type S = { [k: string]: any };

const RANK: { [k in Severity]: number } = { breaking: 0, warning: 1, safe: 2 };

function obj(schema: Schema): S {
  return schema === true || schema === undefined ? {} : schema === false ? { not: {} } : schema;
}

function label(path: string): string {
  return path ? `\`${path}\`` : "the arguments";
}

function show(v: unknown): string {
  return JSON.stringify(v);
}

// Does `wanted` (a type list) accept every value of type `t`?
function covers(wanted: string[], t: string): boolean {
  return wanted.includes(t) || (t === "integer" && wanted.includes("number"));
}

class Collector {
  out: Finding[] = [];
  tool = "";
  add(side: Side, path: string, kind: string, severity: Severity, message: string, touch: Finding["touch"] = "none") {
    this.out.push({ tool: this.tool, side, path, kind, severity, message, touch });
  }
}

const RAISE_TIGHTENS = ["minimum", "exclusiveMinimum", "minLength", "minItems", "minProperties"];
const LOWER_TIGHTENS = ["maximum", "exclusiveMaximum", "maxLength", "maxItems", "maxProperties"];

function compareInput(c: Collector, oldS: Schema, newS: Schema, oldRoot: Schema, newRoot: Schema, path: string) {
  const oRaw = resolve(oldS, oldRoot), nRaw = resolve(newS, newRoot);
  if (oRaw === false) return;
  if (nRaw === false) {
    c.add("input", path, "not-accepted", "breaking", `${label(path)}: no value is accepted any more`, "rejected");
    return;
  }
  const o = obj(oRaw), n = obj(nRaw);

  const to = types(o), tn = types(n);
  if (tn && (!to || to.some((t) => !covers(tn, t)))) {
    c.add("input", path, "type-narrowed", "breaking",
      `${label(path)}: now only ${tn.join(" or ")}${to ? ` (was ${to.join(" or ")})` : ""}`, "rejected");
  } else if (to && (!tn || tn.some((t) => !covers(to, t)))) {
    c.add("input", path, "type-widened", "safe", `${label(path)}: now also accepts ${tn ? tn.filter((t) => !covers(to, t)).join(" or ") : "any type"}`);
  }

  if (Array.isArray(n.enum)) {
    if (!Array.isArray(o.enum)) {
      c.add("input", path, "enum-added", "breaking", `${label(path)}: now limited to ${n.enum.map(show).join(", ")}`, "rejected");
    } else {
      const removed = o.enum.filter((v: unknown) => !n.enum.some((w: unknown) => equal(v, w)));
      const added = n.enum.filter((v: unknown) => !o.enum.some((w: unknown) => equal(v, w)));
      if (removed.length) {
        c.add("input", path, "enum-removed", "breaking", `${label(path)}: ${removed.map(show).join(", ")} no longer allowed`, "rejected");
      }
      if (added.length) c.add("input", path, "enum-widened", "safe", `${label(path)}: now also allows ${added.map(show).join(", ")}`);
    }
  } else if (Array.isArray(o.enum)) {
    c.add("input", path, "enum-dropped", "safe", `${label(path)}: no longer limited to a list of values`);
  }
  if ("const" in n && !("const" in o && equal(o.const, n.const))) {
    c.add("input", path, "const", "breaking", `${label(path)}: must now be ${show(n.const)}`, "rejected");
  }

  for (const key of RAISE_TIGHTENS) {
    const ov = typeof o[key] === "number" ? o[key] : undefined, nv = typeof n[key] === "number" ? n[key] : undefined;
    if (nv !== undefined && (ov === undefined || nv > ov)) {
      c.add("input", path, "bound", "breaking", `${label(path)}: ${key} ${ov === undefined ? `set to ${nv}` : `raised from ${ov} to ${nv}`}`, "rejected");
    } else if (ov !== undefined && (nv === undefined || nv < ov)) {
      c.add("input", path, "bound-loosened", "safe", `${label(path)}: ${key} ${nv === undefined ? "removed" : `lowered from ${ov} to ${nv}`}`);
    }
  }
  for (const key of LOWER_TIGHTENS) {
    const ov = typeof o[key] === "number" ? o[key] : undefined, nv = typeof n[key] === "number" ? n[key] : undefined;
    if (nv !== undefined && (ov === undefined || nv < ov)) {
      c.add("input", path, "bound", "breaking", `${label(path)}: ${key} ${ov === undefined ? `set to ${nv}` : `lowered from ${ov} to ${nv}`}`, "rejected");
    } else if (ov !== undefined && (nv === undefined || nv > ov)) {
      c.add("input", path, "bound-loosened", "safe", `${label(path)}: ${key} ${nv === undefined ? "removed" : `raised from ${ov} to ${nv}`}`);
    }
  }
  if (typeof n.pattern === "string" && n.pattern !== o.pattern) {
    c.add("input", path, "pattern", "breaking",
      `${label(path)}: ${typeof o.pattern === "string" ? "pattern changed" : "new pattern"} ${n.pattern}`, "rejected");
  }
  if (("default" in o || "default" in n) && !equal(o.default, n.default)) {
    c.add("input", path, "default-changed", "warning",
      `${label(path)}: default changed from ${show(o.default) ?? "none"} to ${show(n.default) ?? "none"}; calls that leave it out may now get different results`,
      "absent");
  }

  const op: S = o.properties ?? {}, np: S = n.properties ?? {};
  const oReq = new Set<string>(Array.isArray(o.required) ? o.required : []);
  const nReq = new Set<string>(Array.isArray(n.required) ? n.required : []);
  const strict = n.additionalProperties === false;
  for (const key of Object.keys(op)) {
    if (key in np) continue;
    const at = join(path, key);
    if (strict) c.add("input", at, "param-removed", "breaking", `argument \`${at}\` removed; calls that send it are rejected`, "rejected");
    else c.add("input", at, "param-ignored", "warning", `argument \`${at}\` removed from the schema; calls that still send it may have it ignored`, "present");
  }
  for (const key of Object.keys(np)) {
    const at = join(path, key);
    if (!(key in op)) {
      if (nReq.has(key)) c.add("input", at, "param-required", "breaking", `new required argument \`${at}\``, "rejected");
      else c.add("input", at, "param-added", "safe", `new optional argument \`${at}\``);
      continue;
    }
    if (nReq.has(key) && !oReq.has(key)) c.add("input", at, "now-required", "breaking", `argument \`${at}\` is now required`, "rejected");
    if (oReq.has(key) && !nReq.has(key)) c.add("input", at, "now-optional", "safe", `argument \`${at}\` is now optional`);
    const od = obj(resolve(op[key], oldRoot)).description, nd = obj(resolve(np[key], newRoot)).description;
    if (od !== nd) c.add("description", at, "param-description", "safe", `argument \`${at}\`: description changed`);
    compareInput(c, op[key], np[key], oldRoot, newRoot, at);
  }
  if (strict && o.additionalProperties !== false && types(o)?.includes("object") !== false) {
    c.add("input", path, "extra-rejected", "breaking", `${label(path)}: arguments not in the schema are now rejected`, "rejected");
  }
  if (o.items && n.items && !Array.isArray(o.items) && !Array.isArray(n.items)) {
    compareInput(c, o.items, n.items, oldRoot, newRoot, `${path}[]`);
  }
}

function compareOutput(c: Collector, oldS: Schema, newS: Schema, oldRoot: Schema, newRoot: Schema, path: string) {
  const o = obj(resolve(oldS, oldRoot)), n = obj(resolve(newS, newRoot));
  const where = path ? `result field \`${path}\`` : "the result";
  const to = types(o), tn = types(n);
  if (tn && to && tn.some((t) => !covers(to, t))) {
    c.add("output", path, "result-type", "breaking", `${where}: may now be ${tn.filter((t) => !covers(to, t)).join(" or ")} (was ${to.join(" or ")})`);
  } else if (to && !tn) {
    c.add("output", path, "result-type", "breaking", `${where}: no longer has a declared type (was ${to.join(" or ")})`);
  }
  if (Array.isArray(n.enum) && Array.isArray(o.enum)) {
    const added = n.enum.filter((v: unknown) => !o.enum.some((w: unknown) => equal(v, w)));
    if (added.length) c.add("output", path, "result-enum", "warning", `${where}: may now be ${added.map(show).join(", ")}`);
  }
  const op: S = o.properties ?? {}, np: S = n.properties ?? {};
  const oReq = new Set<string>(Array.isArray(o.required) ? o.required : []);
  const nReq = new Set<string>(Array.isArray(n.required) ? n.required : []);
  for (const key of Object.keys(op)) {
    const at = join(path, key);
    if (!(key in np)) {
      c.add("output", at, "result-field-removed", "breaking", `result field \`${at}\` removed`);
      continue;
    }
    if (oReq.has(key) && !nReq.has(key)) c.add("output", at, "result-field-optional", "warning", `result field \`${at}\` may now be missing`);
    compareOutput(c, op[key], np[key], oldRoot, newRoot, at);
  }
  for (const key of Object.keys(np)) if (!(key in op)) c.add("output", join(path, key), "result-field-added", "safe", `new result field \`${join(path, key)}\``);
  if (o.items && n.items && !Array.isArray(o.items) && !Array.isArray(n.items)) compareOutput(c, o.items, n.items, oldRoot, newRoot, `${path}[]`);
}

// Effective hints, with the defaults the MCP specification gives when a hint is absent.
function hints(t: Tool) {
  const a = t.annotations ?? {};
  const readOnly = a.readOnlyHint === true;
  return { readOnly, destructive: readOnly ? false : a.destructiveHint !== false, openWorld: a.openWorldHint !== false };
}

export function diffTools(oldTools: Tool[], newTools: Tool[]): Finding[] {
  const c = new Collector();
  const oldBy = new Map(oldTools.map((t) => [t.name, t]));
  const newBy = new Map(newTools.map((t) => [t.name, t]));
  const added = newTools.filter((t) => !oldBy.has(t.name));

  for (const o of oldTools) {
    c.tool = o.name;
    const n = newBy.get(o.name);
    if (!n) {
      const twin = added.find((t) => equal(t.inputSchema, o.inputSchema));
      c.add("tool", "", "tool-removed", "breaking", twin ? `tool removed (looks renamed to \`${twin.name}\`)` : "tool removed", "tool");
      continue;
    }
    compareInput(c, o.inputSchema ?? true, n.inputSchema ?? true, o.inputSchema ?? true, n.inputSchema ?? true, "");
    if (o.outputSchema && !n.outputSchema) c.add("output", "", "output-schema-dropped", "warning", "no longer declares an output schema");
    else if (!o.outputSchema && n.outputSchema) c.add("output", "", "output-schema-added", "safe", "now declares an output schema");
    else if (o.outputSchema && n.outputSchema) compareOutput(c, o.outputSchema, n.outputSchema, o.outputSchema, n.outputSchema, "");
    if ((o.description ?? "") !== (n.description ?? "")) c.add("description", "", "description-changed", "safe", "description changed");
    if ((o.title ?? "") !== (n.title ?? "")) c.add("description", "", "title-changed", "safe", "title changed");
    const ho = hints(o), hn = hints(n);
    if (ho.readOnly && !hn.readOnly) {
      c.add("annotations", "", "no-longer-read-only", "warning", "no longer marked read-only; agents and replays may have treated it as safe to call", "tool");
    }
    if (!ho.destructive && hn.destructive) c.add("annotations", "", "now-destructive", "warning", "may now change or delete data (destructive hint)", "tool");
    if (!ho.openWorld && hn.openWorld) c.add("annotations", "", "now-open-world", "warning", "now reaches systems outside the server (open-world hint)", "tool");
  }
  for (const n of added) {
    c.tool = n.name;
    c.add("tool", "", "tool-added", "safe", "new tool");
  }
  return c.out.sort((a, b) => RANK[a.severity] - RANK[b.severity] || a.tool.localeCompare(b.tool) || a.path.localeCompare(b.path));
}

export function worst(findings: Finding[]): Severity {
  if (findings.some((f) => f.severity === "breaking")) return "breaking";
  if (findings.some((f) => f.severity === "warning")) return "warning";
  return "safe";
}
