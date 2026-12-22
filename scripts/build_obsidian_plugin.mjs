import fs from "node:fs";
import path from "node:path";
import { builtinModules, createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const pluginDir = path.join(rootDir, "paperforge", "plugin");

// Resolve esbuild from either root or plugin node_modules
// so `npm run build` works identically in Obsidian's root verifier and locally.
const requireFromHere = createRequire(import.meta.url);
function resolveDep(id) {
  for (const base of [
    path.join(rootDir, "node_modules"),
    path.join(pluginDir, "node_modules"),
  ]) {
    const cand = path.join(base, id);
    if (fs.existsSync(cand)) {
      return requireFromHere(cand);
    }
  }
  return requireFromHere(id);
}

const esbuild = resolveDep("esbuild");
const builtins = builtinModules;

const prod = !process.argv.includes("dev");
const pkg = JSON.parse(
  fs.readFileSync(path.join(pluginDir, "package.json"), "utf8")
);
const minEngineVersion = String(pkg.minEngineVersion || pkg.version || "");
const outfile = path.join(pluginDir, "main.js");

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
  entryPoints: [path.join(pluginDir, "src", "main.ts")],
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
  outfile,
  minify: prod,
});

// Stage main.js at repo root during root builds for Obsidian build verification
fs.copyFileSync(outfile, path.join(rootDir, "main.js"));
