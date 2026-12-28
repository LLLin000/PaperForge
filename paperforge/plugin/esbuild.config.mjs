import fs from "node:fs";
import { builtinModules } from "node:module";
import esbuild from "esbuild";

const builtins = Array.from(
  new Set(
    builtinModules.flatMap((m) =>
      m.startsWith("node:") ? [m, m.slice(5)] : [m, `node:${m}`]
    )
  )
);

const prod = process.argv[2] === "production";
const pkg = JSON.parse(
  fs.readFileSync(new URL("./package.json", import.meta.url), "utf8")
);
const minEngineVersion = String(pkg.minEngineVersion || pkg.version || "");

const stripDevGalleryPlugin = {
  name: "strip-dev-gallery",
  setup(build) {
    if (!prod) return;
    build.onResolve({ filter: /views\/ui-gallery$/ }, () => ({
      path: "virtual:strip-dev-gallery",
      namespace: "strip-dev-gallery",
    }));
    build.onLoad({ filter: /.*/, namespace: "strip-dev-gallery" }, () => ({
      contents:
        "export class PaperForgeGalleryView { static async open() { return null; } }",
      loader: "js",
    }));
  },
};

await esbuild.build({
  entryPoints: ["src/main.ts"],
  bundle: true,
  plugins: [stripDevGalleryPlugin],
  define: {
    "process.env.PF_MIN_ENGINE_VERSION": JSON.stringify(minEngineVersion),
    "process.env.PF_INCLUDE_GALLERY": JSON.stringify(prod ? "0" : "1"),
  },
  external: [
    "obsidian",
    "electron",
    "@codemirror/autocomplete",
    "@codemirror/collab",
    "@codemirror/commands",
    "@codemirror/language",
    "@codemirror/lint",
    "@codemirror/search",
    "@codemirror/state",
    "@codemirror/view",
    "@lezer/common",
    "@lezer/highlight",
    "@lezer/lr",
    ...builtins,
  ],
  format: "cjs",
  target: "es2022",
  charset: "utf8",
  logLevel: "info",
  sourcemap: prod ? false : "inline",
  treeShaking: true,
  legalComments: prod ? "none" : "eof",
  outfile: "main.js",
  minify: prod,
});
