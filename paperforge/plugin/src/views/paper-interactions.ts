import * as obsidian from "obsidian";
import { getActiveLang, t } from "../i18n";
import { pfNotify } from "../services/notify";

export interface SafeOpenVaultFileOptions {
  filePath?: string | null;
  zoteroKey?: string | null;
  mod?: boolean | "tab" | "split" | "window";
  preferRootLeaf?: boolean;
  missingNotice?: string;
}

/**
 * Safely open an existing vault note or asset without calling `openLinkText` on
 * non-existent paths (which creates 0-byte phantom files or fails on OS paths).
 * When a path is stale or points to a 0-byte stub and `zoteroKey` is provided,
 * recovers by scanning `getMarkdownFiles()` for a non-empty matching note.
 */
export async function openVaultFileSafely(
  app: unknown,
  opts: SafeOpenVaultFileOptions
): Promise<boolean> {
  const appObj = app as {
    vault?: {
      getAbstractFileByPath?: (p: string) => {
        path?: string;
        basename?: string;
        extension?: string;
        stat?: { size?: number };
      } | null;
      getMarkdownFiles?: () => Array<{
        path: string;
        basename?: string;
        extension?: string;
        stat?: { size?: number };
      }>;
    };
    workspace?: {
      getLeaf?: (newLeaf?: boolean | "tab" | "split" | "window") => {
        openFile?: (f: unknown) => Promise<void>;
      } | null;
      getMostRecentLeaf?: () => {
        openFile?: (f: unknown) => Promise<void>;
      } | null;
      revealLeaf?: (leaf: unknown) => Promise<void> | void;
      setActiveLeaf?: (leaf: unknown, opts?: { focus?: boolean }) => void;
      openLinkText?: (
        linktext: string,
        sourcePath: string,
        newLeaf?: boolean | "tab" | "split" | "window"
      ) => Promise<void> | void;
    };
  } | null;

  const rawPath = String(opts.filePath ?? "");
  const normPath = rawPath.replace(/\\/g, "/").trim();
  const zoteroKey = String(opts.zoteroKey ?? "").trim();

  const callOpenLink = async (pathToOpen: string): Promise<void> => {
    const ws = appObj?.workspace;
    if (typeof ws?.openLinkText !== "function") return;
    if (opts.mod !== undefined) {
      await ws.openLinkText(pathToOpen, "", opts.mod);
    } else {
      await ws.openLinkText(pathToOpen, "");
    }
  };

  const vaultApi = appObj?.vault;
  if (typeof vaultApi?.getAbstractFileByPath === "function") {
    const direct = normPath ? vaultApi.getAbstractFileByPath(normPath) : null;
    const isFileNode = (node: unknown): boolean =>
      Boolean(node) &&
      typeof node === "object" &&
      "extension" in (node as Record<string, unknown>);
    const directHealthy =
      isFileNode(direct) &&
      ((direct as { stat?: { size?: number } })?.stat?.size ?? 1) > 0;

    let targetFile = directHealthy ? direct : null;
    if (
      !targetFile &&
      zoteroKey &&
      typeof vaultApi.getMarkdownFiles === "function"
    ) {
      const matches = vaultApi
        .getMarkdownFiles()
        .filter(
          (f) =>
            f.basename === zoteroKey ||
            (typeof f.basename === "string" &&
              f.basename.startsWith(`${zoteroKey} - `))
        );
      targetFile =
        matches.find((f) => (f.stat?.size ?? 1) > 0) ??
        (isFileNode(direct) ? direct : (matches[0] ?? null));
    } else if (!targetFile && isFileNode(direct)) {
      targetFile = direct;
    }

    if (targetFile) {
      const ws = appObj?.workspace;
      if (typeof ws?.getLeaf === "function") {
        const leaf = opts.mod
          ? ws.getLeaf(opts.mod)
          : opts.preferRootLeaf
            ? (ws.getMostRecentLeaf?.() ?? ws.getLeaf("tab"))
            : ws.getLeaf(false);
        if (typeof leaf?.openFile === "function") {
          await leaf.openFile(targetFile);
          await ws.revealLeaf?.(leaf);
          ws.setActiveLeaf?.(leaf, { focus: true });
          return true;
        }
      }
      await callOpenLink(targetFile.path || normPath);
      return true;
    }

    pfNotify(appObj, {
      message:
        opts.missingNotice ||
        t("paper_note_missing") ||
        "Note not found in vault.",
      tone: "warning",
    });
    return false;
  }

  if (!normPath) {
    pfNotify(appObj, {
      message:
        opts.missingNotice ||
        t("paper_note_missing") ||
        "Note path unavailable.",
      tone: "warning",
    });
    return false;
  }
  await callOpenLink(rawPath);
  return true;
}

export type CanonicalIndexStatus =
  | "no_pdf"
  | "pdf_only"
  | "indexing"
  | "needs_repair"
  | "indexed_text_only"
  | "indexed";

const CANONICAL_INDEX_STATUS_LABELS: Record<
  CanonicalIndexStatus,
  [string, string]
> = {
  no_pdf: ["无 PDF", "No PDF"],
  pdf_only: ["仅 PDF", "PDF Only"],
  indexing: ["索引中", "Indexing"],
  needs_repair: ["待修复", "Needs Repair"],
  indexed_text_only: ["已 OCR", "OCR Done"],
  indexed: ["已索引", "Indexed"],
};

/**
 * Single canonical 6-state vocabulary shared across Base, Companion,
 * Floating Orb, Quick Switcher, OCR Diagnostic Modal, and PDF Reader.
 */
export function formatCanonicalIndexStatusLabel(
  status: CanonicalIndexStatus,
  lang?: "zh" | "en"
): string {
  const active = lang ?? getActiveLang();
  const pair = CANONICAL_INDEX_STATUS_LABELS[status];
  if (!pair) return String(status ?? "");
  return active === "zh" ? pair[0] : pair[1];
}

const CANONICAL_FETCH_SUCCESS_STATUSES = new Set([
  "OK",
  "SUCCESS",
  "SUCCEEDED",
  "DOWNLOADED",
  "SAVED",
  "FETCHED",
  "CACHED",
  "COMPLETED",
  "WRITTEN",
  "FOUND_LOCAL",
]);

const CANONICAL_FETCH_LOGIN_WALL_STATUSES = new Set([
  "WEBVPN_EXPIRED",
  "BLOCKED_BY_HOST",
  "MANUAL_REQUIRED",
  "NEEDS_LOGIN",
  "LOGIN_REQUIRED",
  "CAPTCHA_REQUIRED",
  "CHALLENGE_REQUIRED",
]);

function pickCanonicalFetchToken(
  ...objects: Array<Record<string, unknown> | null | undefined>
): string {
  for (const obj of objects) {
    if (!obj) continue;
    for (const field of ["status", "outcome", "code", "error_code"]) {
      const val = obj[field];
      if (typeof val === "string" && val.trim()) {
        return val.trim().toUpperCase();
      }
    }
  }
  return "";
}

/**
 * Canonical fetch success classifier shared across Orb, Base, and Companion.
 */
export function isCanonicalFetchSuccess(
  res: Record<string, unknown> | null | undefined
): boolean {
  if (!res || typeof res !== "object") return false;
  const fetchObj =
    res.fetch && typeof res.fetch === "object" && !Array.isArray(res.fetch)
      ? (res.fetch as Record<string, unknown>)
      : null;
  if (res.ok === false || fetchObj?.ok === false) return false;
  if (
    res.pdf_downloaded === true ||
    fetchObj?.pdf_downloaded === true ||
    res.local_pdf_archived === true ||
    fetchObj?.local_pdf_archived === true
  ) {
    return true;
  }
  const token = pickCanonicalFetchToken(fetchObj, res);
  return (
    token.length > 0 &&
    (token.startsWith("FETCHED_") ||
      CANONICAL_FETCH_SUCCESS_STATUSES.has(token))
  );
}

/**
 * Canonical login-wall / WebVPN expiry / anti-bot challenge classifier shared
 * across Orb, Base, and Companion.
 */
export function isCanonicalFetchLoginWall(
  res: Record<string, unknown> | null | undefined
): boolean {
  if (!res || typeof res !== "object") return false;
  const fetchObj =
    res.fetch && typeof res.fetch === "object" && !Array.isArray(res.fetch)
      ? (res.fetch as Record<string, unknown>)
      : null;
  if (
    res.needs_login === true ||
    fetchObj?.needs_login === true ||
    res.webvpn_expired === true ||
    fetchObj?.webvpn_expired === true
  ) {
    return true;
  }
  const token = pickCanonicalFetchToken(fetchObj, res);
  return token.length > 0 && CANONICAL_FETCH_LOGIN_WALL_STATUSES.has(token);
}

export interface UnifiedPaperMenuOptions {
  host?: unknown;
  key: string;
  title?: string;
  notePath?: string | null;
  hasPdf?: boolean;
  indexStatus?: CanonicalIndexStatus;
  needsDiagnostic?: boolean;
  onOpenNote?: () => void;
  onOpenPdf?: () => void;
  onOpenSplit?: () => void;
  onRunOcr?: () => void;
  onEmbedPaper?: () => void;
  onFetchPdf?: () => void;
  onAssignProject?: () => void;
  onOpenDiagnostic?: () => void;
}

/**
 * Bind Obsidian's native Ctrl/Cmd+Hover Page Preview trigger to any paper element.
 * Safely degrades to a no-op under minimal test harnesses where workspace.trigger is absent.
 */
export function bindObsidianHoverPreview(
  app: unknown,
  targetEl: HTMLElement | null | undefined,
  sourceId: string,
  linkPath?: string | null
): void {
  if (!targetEl || !linkPath) return;
  targetEl.addEventListener("mouseover", (event: MouseEvent) => {
    const ws = (
      app as {
        workspace?: { trigger?: (ev: string, data: unknown) => void };
      } | null
    )?.workspace;
    if (typeof ws?.trigger !== "function") return;
    ws.trigger("hover-link", {
      event,
      source: sourceId,
      hoverParent: ws,
      targetEl,
      linktext: linkPath,
    });
  });
}

/**
 * Open a consistent Obsidian-native context menu tailored to the paper's live state.
 */
export function openUnifiedPaperContextMenu(
  event: MouseEvent,
  opts: UnifiedPaperMenuOptions
): void {
  const MenuCtor = (obsidian as unknown as Record<string, unknown>).Menu as
    | (new () => {
        addItem: (
          cb: (item: {
            setTitle: (title: string) => unknown;
            setIcon?: (icon: string) => unknown;
            onClick: (cb: () => void) => unknown;
          }) => void
        ) => void;
        addSeparator?: () => void;
        showAtMouseEvent: (e: MouseEvent) => void;
      })
    | undefined;
  if (typeof MenuCtor !== "function") return;
  event.preventDefault();
  event.stopPropagation();

  const isZh = getActiveLang() === "zh";
  const tr = (key: string, fallback: string): string => {
    const val = t(key);
    return val && val !== key ? val : fallback;
  };
  const st = opts.indexStatus;
  const isNoPdf = st === "no_pdf" || !opts.hasPdf;
  const isRepair = st === "needs_repair" || Boolean(opts.needsDiagnostic);
  const isOcrOnly = st === "indexed_text_only";
  const isIndexed = st === "indexed";
  const isIndexing = st === "indexing";

  const menu = new MenuCtor();
  const add = (title: string, icon: string, cb: () => void): void => {
    menu.addItem((item) => {
      item.setTitle(title);
      item.setIcon?.(icon);
      item.onClick(cb);
    });
  };

  // Primary state-specific actions first
  if (isNoPdf && opts.onFetchPdf) {
    add(
      tr("ctx_fetch_pdf", isZh ? "抓取原文 PDF" : "Fetch PDF"),
      "download",
      () => opts.onFetchPdf?.()
    );
  }
  if (isRepair && opts.onOpenDiagnostic) {
    add(
      tr(
        "ctx_diag_repair_ocr",
        isZh ? "诊断与修复 OCR" : "Diagnose & Repair OCR"
      ),
      "stethoscope",
      () => opts.onOpenDiagnostic?.()
    );
  }
  if (!isNoPdf && opts.onOpenPdf) {
    add(t("ctx_open_pdf"), "book-open", () => opts.onOpenPdf?.());
  }
  if (!isNoPdf && opts.notePath && opts.onOpenSplit) {
    add(t("pdf_open_note_split"), "columns-2", () => opts.onOpenSplit?.());
  }
  if (opts.onOpenNote && opts.notePath) {
    add(t("ctx_open_note"), "file-text", () => opts.onOpenNote?.());
  }

  // State-specific pipeline actions
  let sepAdded = false;
  const ensureSep = (): void => {
    if (!sepAdded) {
      menu.addSeparator?.();
      sepAdded = true;
    }
  };
  if (isOcrOnly && opts.onEmbedPaper) {
    ensureSep();
    add(
      tr("ctx_build_vectors", isZh ? "补全语义向量" : "Build Vectors"),
      "sparkles",
      () => opts.onEmbedPaper?.()
    );
  }
  if (!isNoPdf && !isIndexing && opts.onRunOcr) {
    ensureSep();
    const ocrLbl =
      isRepair || isOcrOnly || isIndexed
        ? tr("ctx_rerun_ocr", isZh ? "重新解析 OCR" : "Re-run OCR")
        : t("base_run_selected_ocr");
    add(
      ocrLbl,
      isRepair || isOcrOnly || isIndexed ? "refresh-cw" : "play",
      () => opts.onRunOcr?.()
    );
  }
  if (!isRepair && (isOcrOnly || isIndexed) && opts.onOpenDiagnostic) {
    ensureSep();
    add(t("ctx_open_diag"), "stethoscope", () => opts.onOpenDiagnostic?.());
  }
  if (opts.onAssignProject) {
    ensureSep();
    add(
      tr("ctx_assign_project", isZh ? "归入项目文件夹…" : "Assign to Project…"),
      "folder-plus",
      () => opts.onAssignProject?.()
    );
  }
  if (opts.key) {
    menu.addSeparator?.();
    add(t("ctx_copy_key").replace("{key}", opts.key), "copy", () => {
      const failMsg = tr(
        "ctx_copy_key_failed",
        isZh ? "无法复制到剪贴板" : "Could not copy key to clipboard"
      );
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        void navigator.clipboard
          .writeText(opts.key)
          .then(() => {
            pfNotify(opts.host ?? null, {
              message: t("ctx_copied_key").replace("{key}", opts.key),
              tone: "success",
            });
          })
          .catch(() => {
            pfNotify(opts.host ?? null, {
              message: failMsg,
              tone: "danger",
            });
          });
      } else {
        pfNotify(opts.host ?? null, {
          message: failMsg,
          tone: "danger",
        });
      }
    });
  }
  menu.showAtMouseEvent(event);
}
