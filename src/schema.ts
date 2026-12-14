// A JSON Schema validator for the parts of the standard tool schemas use: types, enums, required and
// extra properties, bounds, lengths, patterns, items, local $refs and the anyOf/oneOf/allOf combinators.
// Formats and rarer keywords are skipped (treated as passing) rather than guessed.

import type { Json, Schema } from "./types.ts";

export interface Problem {
  path: string; // where in the arguments: "priority", "filters.status", "tags[2]"
  keyword: string;
  message: string;
}

type Obj = { [k: string]: Json };

export function join(path: string, key: string | number): string {
  if (typeof key === "number") return `${path}[${key}]`;
  return path ? `${path}.${key}` : key;
}

export function resolve(schema: Schema, root: Schema): Schema {
  for (let hops = 0; hops < 20 && typeof schema === "object" && typeof schema.$ref === "string"; hops++) {
    const ref: string = schema.$ref;
    if (!ref.startsWith("#")) return true; // remote refs: not fetched, so not checked
    let target: unknown = root;
    for (const part of ref.slice(1).split("/").filter(Boolean)) {
      const key = decodeURIComponent(part.replace(/~1/g, "/").replace(/~0/g, "~"));
      target = typeof target === "object" && target !== null ? (target as Obj)[key] : undefined;
    }
    if (target === undefined) return true;
    schema = target as Schema;
  }
  return schema;
}

export function typeOf(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "number";
  return typeof value;
}

export function types(schema: Schema): string[] | null {
  if (typeof schema !== "object") return null;
  if (typeof schema.type === "string") return [schema.type];
  if (Array.isArray(schema.type)) return schema.type.map(String);
  return null;
}

function matchesType(value: unknown, wanted: string): boolean {
  const actual = typeOf(value);
  if (wanted === "number") return actual === "number" || actual === "integer";
  return actual === wanted;
}

export function equal(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => equal(x, b[i]));
  const ka = Object.keys(a), kb = Object.keys(b);
  return ka.length === kb.length && ka.every((k) => equal((a as Obj)[k], (b as Obj)[k]));
}

function show(value: unknown): string {
  const text = JSON.stringify(value);
  return text && text.length > 40 ? text.slice(0, 37) + "..." : String(text);
}

export function validate(schema: Schema, value: unknown, root: Schema = schema, path = ""): Problem[] {
  schema = resolve(schema, root);
  if (schema === true) return [];
  if (schema === false) return [{ path, keyword: "false", message: "no value is allowed here" }];
  const s = schema;
  const problems: Problem[] = [];
  const add = (keyword: string, message: string, at = path) => problems.push({ path: at, keyword, message });

  const wanted = types(s);
  if (wanted && !wanted.some((t) => matchesType(value, t))) {
    add("type", `expected ${wanted.join(" or ")}, got ${typeOf(value)}`);
    return problems; // the rest would only repeat the same mistake
  }
  if (Array.isArray(s.enum) && !s.enum.some((e: unknown) => equal(e, value))) {
    add("enum", `${show(value)} is not one of ${s.enum.map(show).join(", ")}`);
  }
  if ("const" in s && !equal(s.const, value)) add("const", `must be ${show(s.const)}`);

  if (typeof value === "number") {
    if (typeof s.minimum === "number" && (s.exclusiveMinimum === true ? value <= s.minimum : value < s.minimum)) {
      add("minimum", `${value} is below the minimum ${s.minimum}`);
    }
    if (typeof s.maximum === "number" && (s.exclusiveMaximum === true ? value >= s.maximum : value > s.maximum)) {
      add("maximum", `${value} is above the maximum ${s.maximum}`);
    }
    if (typeof s.exclusiveMinimum === "number" && value <= s.exclusiveMinimum) add("exclusiveMinimum", `must be above ${s.exclusiveMinimum}`);
    if (typeof s.exclusiveMaximum === "number" && value >= s.exclusiveMaximum) add("exclusiveMaximum", `must be below ${s.exclusiveMaximum}`);
    if (typeof s.multipleOf === "number" && s.multipleOf > 0 && Math.abs(value / s.multipleOf - Math.round(value / s.multipleOf)) > 1e-9) {
      add("multipleOf", `must be a multiple of ${s.multipleOf}`);
    }
  }
  if (typeof value === "string") {
    const length = [...value].length;
    if (typeof s.minLength === "number" && length < s.minLength) add("minLength", `shorter than ${s.minLength} characters`);
    if (typeof s.maxLength === "number" && length > s.maxLength) add("maxLength", `longer than ${s.maxLength} characters`);
    if (typeof s.pattern === "string") {
      let re: RegExp | null = null;
      try {
        re = new RegExp(s.pattern, "u");
      } catch { /* a pattern JavaScript can't read: skipped */ }
      if (re && !re.test(value)) add("pattern", `${show(value)} doesn't match ${s.pattern}`);
    }
  }
  if (Array.isArray(value)) {
    if (typeof s.minItems === "number" && value.length < s.minItems) add("minItems", `fewer than ${s.minItems} items`);
    if (typeof s.maxItems === "number" && value.length > s.maxItems) add("maxItems", `more than ${s.maxItems} items`);
    const prefix: Schema[] = Array.isArray(s.prefixItems) ? s.prefixItems : Array.isArray(s.items) ? s.items : [];
    value.forEach((item, i) => {
      const itemSchema = i < prefix.length ? prefix[i] : Array.isArray(s.items) ? s.additionalItems : s.items;
      if (itemSchema !== undefined) problems.push(...validate(itemSchema, item, root, join(path, i)));
    });
  }
  if (typeOf(value) === "object") {
    const obj = value as Obj;
    const props: { [k: string]: Schema } = typeof s.properties === "object" && s.properties ? s.properties : {};
    if (Array.isArray(s.required)) {
      for (const key of s.required) if (!(key in obj)) add("required", `missing required ${key}`, join(path, key));
    }
    for (const [key, item] of Object.entries(obj)) {
      if (key in props) {
        problems.push(...validate(props[key], item, root, join(path, key)));
      } else if (s.additionalProperties === false) {
        add("additionalProperties", `unknown argument ${key}`, join(path, key));
      } else if (typeof s.additionalProperties === "object") {
        problems.push(...validate(s.additionalProperties, item, root, join(path, key)));
      }
    }
  }
  if (Array.isArray(s.allOf)) for (const sub of s.allOf) problems.push(...validate(sub, value, root, path));
  if (Array.isArray(s.anyOf) && !s.anyOf.some((sub: Schema) => validate(sub, value, root, path).length === 0)) {
    add("anyOf", "matches none of the allowed shapes");
  }
  if (Array.isArray(s.oneOf)) {
    const passing = s.oneOf.filter((sub: Schema) => validate(sub, value, root, path).length === 0).length;
    if (passing !== 1) add("oneOf", passing ? "matches more than one allowed shape" : "matches none of the allowed shapes");
  }
  return problems;
}
