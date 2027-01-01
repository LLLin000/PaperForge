import fs from "node:fs";
import { builtinModules } from "node:module";
import vm from "node:vm";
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

// Deduplicates repeated en/zh key literals in src/i18n.ts (~35 KiB saved in main.js)
// while keeping LANG.en / LANG.zh runtime objects 100% identical.
const compactI18nPlugin = {
  name: "compact-i18n",
  setup(build) {
    if (!prod) return;
    build.onLoad({ filter: /[/\\]src[/\\]i18n\.ts$/ }, (args) => {
      const src = fs.readFileSync(args.path, "utf8");
      const marker = "const LANG: Record<string, Record<string, string>> = ";
      const startIdx = src.indexOf(marker);
      if (startIdx < 0) return null;
      const braceStart = src.indexOf("{", startIdx + marker.length);
      const endMatch = src.indexOf("\n};", braceStart);
      if (braceStart < 0 || endMatch < 0) return null;
      const objLiteral = src.slice(braceStart, endMatch + 2);
      const langObj = vm.runInNewContext(
        `(${objLiteral})`,
        Object.create(null)
      );
      if (!langObj?.en || !langObj?.zh) return null;
      const pairs = {};
      for (const k of new Set([
        ...Object.keys(langObj.en),
        ...Object.keys(langObj.zh),
      ])) {
        pairs[k] = [langObj.en[k], langObj.zh[k]];
      }
      const replacement =
        `const LANG: Record<string, Record<string, string>> = { en: {}, zh: {} };\n` +
        `for (const [k, v] of Object.entries(${JSON.stringify(pairs)} as Record<string, [string | undefined, string | undefined]>)) {\n` +
        `  if (v[0] !== undefined) LANG.en[k] = v[0];\n` +
        `  if (v[1] !== undefined) LANG.zh[k] = v[1];\n` +
        `}`;
      return {
        contents:
          src.slice(0, startIdx) + replacement + src.slice(endMatch + 3),
        loader: "ts",
      };
    });
  },
};

await esbuild.build({
  entryPoints: ["src/main.ts"],
  bundle: true,
  plugins: [stripDevGalleryPlugin, compactI18nPlugin],
  define: {
    "process.env.PF_MIN_ENGINE_VERSION": JSON.stringify(minEngineVersion),
    "process.env.PF_INCLUDE_GALLERY": JSON.stringify(prod ? "0" : "1"),
    "process.env.PF_ENABLE_LEGACY_MIGRATION": JSON.stringify("1"),
    "process.env.PF_DEFAULT_FEEDBACK_URL": JSON.stringify(
      process.env.PAPERFORGE_FEEDBACK_ENDPOINT ||
        "https://dev.asterlab.party/api/paperforge-feedback"
    ),
    "process.env.PF_DEFAULT_FEEDBACK_KEY": JSON.stringify(
      process.env.PAPERFORGE_FEEDBACK_KEY || ""
    ),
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
