import fs from "node:fs";
import esbuild from "esbuild";
import builtins from "builtin-modules";

const prod = process.argv[2] === "production";
const pkg = JSON.parse(
  fs.readFileSync(new URL("./package.json", import.meta.url), "utf8")
);
const minEngineVersion = String(pkg.minEngineVersion || pkg.version || "");

await esbuild.build({
  entryPoints: ["src/main.ts"],
  bundle: true,
  define: {
    "process.env.PF_MIN_ENGINE_VERSION": JSON.stringify(minEngineVersion),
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
  logLevel: "info",
  sourcemap: prod ? false : "inline",
  treeShaking: true,
  outfile: "main.js",
  minify: prod,
});
