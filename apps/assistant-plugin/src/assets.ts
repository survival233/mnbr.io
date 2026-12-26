/** The deal page's script, built once when first needed. */
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

let built: Promise<Map<string, Uint8Array>> | undefined;

export function assets(): Promise<Map<string, Uint8Array>> {
  built ??= build({
    entryPoints: { deal: fileURLToPath(new URL("../web/deal.ts", import.meta.url)) },
    bundle: true, splitting: true, format: "esm", minify: true, target: "es2022", write: false,
    outdir: "/assets", entryNames: "[name]", chunkNames: "[name]-[hash]", logLevel: "error",
    define: { "process.env.NODE_ENV": '"production"', global: "globalThis" },
  }).then(
    (r) => new Map(r.outputFiles.map((f) => [f.path.split("/").pop()!, f.contents])),
    (e) => {
      built = undefined;
      throw e;
    },
  );
  return built;
}
