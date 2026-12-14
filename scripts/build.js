// Turn src/*.ts into dist/*.js with Node's own type stripper, so the package runs from node_modules
// (Node won't strip types there) with no compiler and no dependencies.
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";

process.removeAllListeners("warning"); // stripTypeScriptTypes is marked experimental; the notice is noise here
const src = new URL("../src/", import.meta.url);
const out = new URL("../dist/", import.meta.url);
rmSync(out, { recursive: true, force: true });
mkdirSync(out);
for (const name of readdirSync(src).filter((f) => f.endsWith(".ts"))) {
  const code = stripTypeScriptTypes(readFileSync(new URL(name, src), "utf8"), { mode: "strip" })
    .replace(/(from\s+["']\.{1,2}\/[^"']+)\.ts(["'])/g, "$1.js$2");
  writeFileSync(new URL(name.replace(/\.ts$/, ".js"), out), code);
}
