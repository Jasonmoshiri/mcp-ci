// Run one version of the made-up tickets server over stdio: `node bench/server.ts --case <name>`.
// `base` is the first version; every other name is a change case from cases.ts.

import process from "node:process";
import { variantOf } from "./cases.ts";
import { serve } from "./mini-server.ts";
import { tools } from "./tickets.ts";

const at = process.argv.indexOf("--case");
const name = at > 0 ? process.argv[at + 1] : "base";
serve("tickets", name === "base" ? "1.0.0" : "1.1.0", tools(variantOf(name)));
