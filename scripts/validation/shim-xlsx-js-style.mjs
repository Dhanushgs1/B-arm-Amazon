import { createRequire } from "node:module";
const require = createRequire(process.env.APP_ROOT + "/package.json");
const X = require("xlsx-js-style");
export default X;
export const utils = X.utils, write = X.write, writeFile = X.writeFile, read = X.read, SSF = X.SSF;
