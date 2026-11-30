// node --import ./scripts/validation/register.mjs … — lets plain Node run the app's TypeScript
// (Node 22 strips types) with its "@/…" import alias. Read-only tooling; nothing here writes anywhere.
import { register } from "node:module";
register("./loader-hooks.mjs", import.meta.url);
