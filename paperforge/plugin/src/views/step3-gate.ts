export type Step3BlockResult = { blocked: boolean; reason?: "ocr" | "zotero" };

export function shouldBlockStep3(
  _keyValidated: boolean,
  zoteroDataDir: string
): Step3BlockResult {
  if (!zoteroDataDir || !zoteroDataDir.trim()) {
    return { blocked: true, reason: "zotero" };
  }
  return { blocked: false };
}
