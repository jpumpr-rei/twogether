// Lets the tests load the app's TypeScript modules, which import each other as "./name" or
// "@/lib/name". Used with: node --import ./scripts/ts-resolve.mjs
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";

const SRC = new URL("../src/", import.meta.url);

registerHooks({
  resolve(specifier, context, next) {
    let url = null;
    if (specifier.startsWith("@/")) url = new URL(specifier.slice(2), SRC);
    else if (/^\.\.?\//.test(specifier) && context.parentURL?.startsWith(SRC.href)) {
      url = new URL(specifier, context.parentURL);
    }
    if (url && !existsSync(fileURLToPath(url)) && existsSync(fileURLToPath(url) + ".ts")) {
      return next(url.href + ".ts", context);
    }
    return next(specifier, context);
  },
});
