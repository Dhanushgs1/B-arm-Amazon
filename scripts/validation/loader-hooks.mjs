// Resolves the app's "@/..." alias and extension-less relative imports to .ts files, and serves the
// xlsx packages through small shims (they are CommonJS, so their named exports are invisible to ESM).
// APP_ROOT selects WHICH checkout is run — the current code or an older one — for before/after runs.
import { existsSync, statSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";
const ROOT = process.env.APP_ROOT;
const tryFile = (p) => {
  for (const c of [p, p + ".ts", p + ".tsx", p + ".js", path.join(p, "index.ts")]) if (existsSync(c) && statSync(c).isFile()) return c;
  return null;
};
export async function resolve(spec, ctx, next) {
  if (spec === "xlsx-js-style" || spec === "xlsx") return { url: new URL(`./shim-${spec}.mjs`, import.meta.url).href, shortCircuit: true };
  if (spec.startsWith("@/")) {
    const f = tryFile(path.join(ROOT, "src", spec.slice(2)));
    if (f) return { url: pathToFileURL(f).href, shortCircuit: true };
  }
  if ((spec.startsWith("./") || spec.startsWith("../")) && ctx.parentURL?.startsWith("file:")) {
    const base = path.dirname(fileURLToPath(ctx.parentURL));
    if (base.startsWith(ROOT) && !base.includes("node_modules")) {
      const f = tryFile(path.resolve(base, spec));
      if (f) return { url: pathToFileURL(f).href, shortCircuit: true };
    }
  }
  return next(spec, ctx);
}
