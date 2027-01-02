import { describe, it, expect } from "vitest";
import * as fs from "fs";
import * as path from "path";

const PLUGIN_ROOT = path.resolve(__dirname, "..");
const SRC_ROOT = path.join(PLUGIN_ROOT, "src");
const STYLES_CSS_PATH = path.join(PLUGIN_ROOT, "styles.css");

/**
 * Shared ratchet ceiling for `box-shadow:` declarations in comment-stripped
 * `paperforge/plugin/styles.css`. Keep in sync with
 * `scripts/check_closed_loop_hygiene.py` (`MAX_BOX_SHADOW_COUNT`).
 * Locked from `css-polish` final count (reduced from 417 -> 331).
 */
const MAX_BOX_SHADOW_COUNT = 331;

const SHARED_CONTRACT_CLASSES = [
  ".pf-kbd",
  ".pf-kv-grid",
  ".pf-kv-row",
  ".pf-kv-key",
  ".pf-kv-val",
  ".pf-input-compact",
  ".pf-secret-field",
  ".pf-secret-value",
  ".pf-secret-actions",
  ".pf-loading-btn",
  ".pf-skeleton-bar",
  ".pf-dropzone",
  ".pf-card-hover-cta",
  ".pf-col-sticky",
  ".pf-split-divider",
  ".pf-step-rail",
  ".pf-step-dot",
  ".pf-mid-trunc",
  ".pf-empty-guided",
  ".pf-inline-err",
  ".pf-guide-scroll-fade",
  ".pf-sel-card-grid",
  ".pf-sel-card",
  ".pf-sel-card-radio",
] as const;

function stripCssComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, "");
}

function listTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...listTsFiles(full));
    } else if (entry.isFile() && entry.name.endsWith(".ts")) {
      out.push(full);
    }
  }
  return out.sort();
}

function extractStringLiterals(
  source: string
): Array<{ line: number; value: string }> {
  const out: Array<{ line: number; value: string }> = [];
  const n = source.length;
  let i = 0;
  let line = 1;
  let inTemplateText = false;
  const tplBraceStack: number[] = [];
  let lastSig = "";
  let lastWord = "";
  const regexPrefixKeywords = new Set([
    "return",
    "throw",
    "case",
    "typeof",
    "void",
    "delete",
    "in",
    "of",
    "new",
    "yield",
    "await",
    "else",
    "do",
    "instanceof",
  ]);

  while (i < n) {
    const ch = source[i];
    if (inTemplateText) {
      const startLine = line;
      let buf = "";
      while (i < n) {
        const tc = source[i];
        if (tc === "\\" && i + 1 < n) {
          buf += tc + source[i + 1];
          if (source[i + 1] === "\n") line += 1;
          i += 2;
          continue;
        }
        if (tc === "`") {
          i += 1;
          inTemplateText = false;
          lastSig = "`";
          lastWord = "";
          break;
        }
        if (tc === "$" && source[i + 1] === "{") {
          i += 2;
          inTemplateText = false;
          tplBraceStack.push(1);
          lastSig = "{";
          lastWord = "";
          break;
        }
        buf += tc;
        if (tc === "\n") line += 1;
        i += 1;
      }
      if (buf) out.push({ line: startLine, value: buf });
      continue;
    }

    if (ch === "/" && source[i + 1] === "/") {
      i += 2;
      while (i < n && source[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && source[i + 1] === "*") {
      i += 2;
      while (i < n) {
        if (source[i] === "\n") line += 1;
        if (source[i] === "*" && source[i + 1] === "/") {
          i += 2;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      const quote = ch;
      const startLine = line;
      let buf = "";
      i += 1;
      while (i < n) {
        const sc = source[i];
        if (sc === "\\" && i + 1 < n) {
          buf += sc + source[i + 1];
          if (source[i + 1] === "\n") line += 1;
          i += 2;
          continue;
        }
        if (sc === quote) {
          i += 1;
          break;
        }
        buf += sc;
        if (sc === "\n") line += 1;
        i += 1;
      }
      out.push({ line: startLine, value: buf });
      lastSig = quote;
      lastWord = "";
      continue;
    }
    if (ch === "`") {
      i += 1;
      inTemplateText = true;
      continue;
    }
    if (
      ch === "/" &&
      (lastSig === "" ||
        "([{,;:!&|?+-*%^~<>=".includes(lastSig) ||
        regexPrefixKeywords.has(lastWord))
    ) {
      let j = i + 1;
      let inClass = false;
      let closed = false;
      while (j < n) {
        const rc = source[j];
        if (rc === "\n") break;
        if (rc === "\\" && j + 1 < n) {
          j += 2;
          continue;
        }
        if (rc === "[") inClass = true;
        else if (rc === "]") inClass = false;
        else if (rc === "/" && !inClass) {
          closed = true;
          j += 1;
          while (j < n && /[a-zA-Z]/.test(source[j])) j += 1;
          break;
        }
        j += 1;
      }
      if (closed) {
        i = j;
        lastSig = "/";
        lastWord = "";
        continue;
      }
    }
    if (tplBraceStack.length > 0) {
      if (ch === "{") tplBraceStack[tplBraceStack.length - 1] += 1;
      else if (ch === "}") {
        tplBraceStack[tplBraceStack.length - 1] -= 1;
        if (tplBraceStack[tplBraceStack.length - 1] === 0) {
          tplBraceStack.pop();
          i += 1;
          inTemplateText = true;
          continue;
        }
      }
    }
    if (ch === "\n") {
      line += 1;
    } else if (/[a-zA-Z0-9_$]/.test(ch)) {
      if (lastSig && !/[a-zA-Z0-9_$]/.test(lastSig)) lastWord = ch;
      else lastWord += ch;
      lastSig = ch;
    } else if (!/\s/.test(ch)) {
      lastSig = ch;
      lastWord = "";
    }
    i += 1;
  }

  return out;
}

function findRuleBlocks(
  cleanCss: string,
  predicate: (selector: string) => boolean
): Array<{ selector: string; body: string }> {
  const blocks: Array<{ selector: string; body: string }> = [];
  const ruleRe = /([^{};]+)\{([^{}]*)\}/g;
  let m: RegExpExecArray | null;
  while ((m = ruleRe.exec(cleanCss)) !== null) {
    const rawSelector = m[1].trim();
    const body = m[2];
    const selectors = rawSelector
      .split(",")
      .map((s) => s.replace(/\s+/g, " ").trim());
    if (selectors.some(predicate)) {
      blocks.push({ selector: rawSelector.replace(/\s+/g, " "), body });
    }
  }
  return blocks;
}

function getDeclarations(body: string, propRe: RegExp): string[] {
  const values: string[] = [];
  for (const part of body.split(";")) {
    const colon = part.indexOf(":");
    if (colon === -1) continue;
    const prop = part.slice(0, colon).trim().toLowerCase();
    const val = part.slice(colon + 1).trim();
    if (propRe.test(prop) && val) values.push(val);
  }
  return values;
}

describe("TopInspo 105-point aesthetic craft & anti-regression gate", () => {
  const rawCss = fs.readFileSync(STYLES_CSS_PATH, "utf8");
  const cleanCss = stripCssComments(rawCss);

  it("forbids drifted '部分解析' in UI source string literals (views/, i18n.ts, settings*.ts)", () => {
    const hits: string[] = [];
    for (const file of listTsFiles(SRC_ROOT)) {
      const rel = path.relative(SRC_ROOT, file).replace(/\\/g, "/");
      const inScope =
        rel.startsWith("views/") ||
        rel === "i18n.ts" ||
        /^settings.*\.ts$/.test(rel);
      if (!inScope) continue;
      const content = fs.readFileSync(file, "utf8");
      for (const lit of extractStringLiterals(content)) {
        if (lit.value.includes("部分解析")) {
          hits.push(`${rel}:${lit.line} -> ${lit.value}`);
        }
      }
    }
    expect(hits, `Drifted '部分解析' found:\n${hits.join("\n")}`).toEqual([]);
  });

  it("keeps @container pf-settings max-width breakpoint <= 480px", () => {
    const widths: number[] = [];
    const re = /@container\s+pf-settings\s*\(\s*max-width\s*:\s*(\d+)px\s*\)/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(cleanCss)) !== null) {
      widths.push(Number(m[1]));
    }
    expect(widths.length).toBeGreaterThan(0);
    for (const w of widths) {
      expect(
        w,
        `@container pf-settings breakpoint ${w}px must be <= 480px`
      ).toBeLessThanOrEqual(480);
    }
  });

  it("keeps .pf-settings-scope .pf-set-group flat (no boxed border/background/border-radius)", () => {
    const blocks = findRuleBlocks(
      cleanCss,
      (s) => s === ".pf-settings-scope .pf-set-group"
    );
    expect(blocks.length).toBeGreaterThan(0);
    const violations: string[] = [];
    for (const { selector, body } of blocks) {
      for (const val of getDeclarations(body, /^border$/)) {
        if (!/^(none|0|0px)$/i.test(val)) {
          violations.push(`${selector} sets boxed border: ${val}`);
        }
      }
      for (const val of getDeclarations(body, /^background(-color)?$/)) {
        if (!/^(transparent|none)$/i.test(val)) {
          violations.push(`${selector} sets boxed background: ${val}`);
        }
      }
      for (const val of getDeclarations(body, /^border-radius$/)) {
        if (!/^(0|0px)$/i.test(val)) {
          violations.push(`${selector} sets boxed border-radius: ${val}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it("keeps .pf-if-pill.is-top free of saturated orange/red/blue/amber fills", () => {
    const blocks = findRuleBlocks(cleanCss, (s) =>
      /\.pf-if-pill\.is-top$/.test(s)
    );
    expect(blocks.length).toBeGreaterThan(0);
    const forbiddenFillRe =
      /(rgba\(\s*(234|245|249|220|239|217)\b|#(?:ea580c|dc2626|f97316|ef4444|d97706|c87010|f5b951|3b82f6|2563eb)\b|--pf-warning|--pf-danger|--pf-accent)/i;
    const violations: string[] = [];
    for (const { selector, body } of blocks) {
      for (const val of getDeclarations(
        body,
        /^(background|background-color|border-color|border)$/
      )) {
        if (forbiddenFillRe.test(val)) {
          violations.push(
            `${selector} uses forbidden saturated fill/border: ${val}`
          );
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it("keeps .pf-storage-seg.* monochrome (no rainbow multi-hue colors)", () => {
    const segRe =
      /\.pf-storage-seg\.(is-library|is-cache|is-backups|is-trash)$/;
    const blocks = findRuleBlocks(cleanCss, (s) => segRe.test(s));
    expect(blocks.length).toBeGreaterThanOrEqual(4);
    const forbiddenHueRe =
      /(#(?:7c3aed|92400e|0d9488|e11d48|3b6fd8|c47f17|2b9d8f|c94a5a)\b|--pf-(accent|warning|danger|cat-))/i;
    const violations: string[] = [];
    for (const { selector, body } of blocks) {
      for (const val of getDeclarations(
        body,
        /^(background|background-color)$/
      )) {
        if (forbiddenHueRe.test(val)) {
          violations.push(`${selector} uses rainbow hue: ${val}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it("keeps healthy status pills (.pf-card-status.is-done, .pf-qs-badge-done) free of saturated green borders/backgrounds", () => {
    const statusRe = /\.(pf-card-status\.is-done|pf-qs-badge-done)$/;
    const blocks = findRuleBlocks(cleanCss, (s) => statusRe.test(s));
    expect(blocks.length).toBeGreaterThan(0);
    const forbiddenGreenRe =
      /(--pf-success|--color-green|rgba\(\s*(47|22|34)\b|#(?:2f7a4f|16a34a|22c55e|15803d)\b)/i;
    const violations: string[] = [];
    for (const { selector, body } of blocks) {
      for (const val of getDeclarations(
        body,
        /^(background|background-color|border|border-color)$/
      )) {
        if (forbiddenGreenRe.test(val)) {
          violations.push(`${selector} uses saturated green chrome: ${val}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it(`enforces box-shadow count ratchet (<= ${MAX_BOX_SHADOW_COUNT})`, () => {
    const matches = cleanCss.match(/\bbox-shadow\s*:/g) ?? [];
    expect(
      matches.length,
      `styles.css has ${matches.length} box-shadow declarations (ratchet cap: ${MAX_BOX_SHADOW_COUNT})`
    ).toBeLessThanOrEqual(MAX_BOX_SHADOW_COUNT);
  });

  it("defines the shared TopInspo CSS class contract in styles.css", () => {
    const missing = SHARED_CONTRACT_CLASSES.filter((cls) => {
      const escaped = cls.replace(".", "\\.");
      return !new RegExp(`${escaped}(?![a-zA-Z0-9_-])`).test(cleanCss);
    });
    expect(
      missing,
      `Missing shared CSS contract classes: ${missing.join(", ")}`
    ).toEqual([]);
  });
});
