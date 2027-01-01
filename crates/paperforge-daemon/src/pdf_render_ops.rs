//! Dynamic `libpdfium` PDF region renderer + pure-Rust PNG/JPEG encoder.
//!
//! Zero Python, zero PyMuPDF, zero compile-time C linkage (musl/macOS/Windows safe):
//! - Runtime loads `pdfium.dll` / `libpdfium.so` / `libpdfium.dylib` via `libloading`
//! - Serializes every `FPDF_*` call behind a process-global `Mutex` (PDFium is NOT thread-safe)
//! - Encodes PNG with existing `flate2` + CRC32 (zero heavy `image` crate)
//! - Encodes JPEG crops with pure-Rust `jpeg-encoder` (quality 88) + `atomic_write_bytes`
//! - `view-pdf` fast-path serves existing OCR figure/table PNG crops from disk
//!   without loading PDFium or touching the PDF at all.

use crate::config_ops::{load_canonical_config, pf_err, pf_ok, resolve_vault_paths, strip_verbatim_prefix};
use crate::mcp::paperforge_home_dir;
use crate::ocr_artifact;
use crate::platform::{atomic_write_bytes, lock_or_recover};
use crate::query_ops::{
    canonical_inside_root, open_readonly_db, resolve_pdf_for_key, table_columns, table_exists,
};
use jpeg_encoder::{ColorType, Encoder as JpegEncoder};
use libloading::Library;
use paperforge_ground::{
    load_blocks_jsonl, load_inventory_json, parse_object_id, GroundingIndex, ObjectKind,
};
use serde_json::{json, Map, Value};
use std::env;
use std::ffi::{c_char, c_float, c_int, c_void};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};

const FPDF_BITMAP_BGR: c_int = 2;
const FPDF_ANNOT: c_int = 1;
const FPDF_REVERSE_BYTE_ORDER: c_int = 16;
const DEFAULT_MAX_EDGE_PX: u32 = 1600;
const DEFAULT_AREA_CROP_DPI: u32 = 200;
const DEFAULT_AREA_JPEG_QUALITY: u8 = 88;
const MAX_PDF_BYTES_FOR_MEM_LOAD: u64 = 512 * 1024 * 1024;
const MAX_UV_SEARCH_DEPTH: usize = 6;
const MAX_UV_SEARCH_ENTRIES: usize = 2000;

type FpdfDoc = *mut c_void;
type FpdfPage = *mut c_void;
type FpdfBitmap = *mut c_void;

struct PdfiumApi {
    _library: Library,
    fpdf_init_library: unsafe extern "C" fn(),
    fpdf_load_mem_document: unsafe extern "C" fn(*const c_void, c_int, *const c_char) -> FpdfDoc,
    fpdf_close_document: unsafe extern "C" fn(FpdfDoc),
    fpdf_get_last_error: unsafe extern "C" fn() -> u32,
    fpdf_get_page_count: unsafe extern "C" fn(FpdfDoc) -> c_int,
    fpdf_load_page: unsafe extern "C" fn(FpdfDoc, c_int) -> FpdfPage,
    fpdf_close_page: unsafe extern "C" fn(FpdfPage),
    fpdf_get_page_width_f: unsafe extern "C" fn(FpdfPage) -> c_float,
    fpdf_get_page_height_f: unsafe extern "C" fn(FpdfPage) -> c_float,
    fpdf_bitmap_create_ex:
        unsafe extern "C" fn(c_int, c_int, c_int, *mut c_void, c_int) -> FpdfBitmap,
    fpdf_bitmap_fill_rect:
        unsafe extern "C" fn(FpdfBitmap, c_int, c_int, c_int, c_int, u32) -> c_int,
    fpdf_bitmap_destroy: unsafe extern "C" fn(FpdfBitmap),
    fpdf_render_page_bitmap:
        unsafe extern "C" fn(FpdfBitmap, FpdfPage, c_int, c_int, c_int, c_int, c_int, c_int),
}

// SAFETY: Every call into `PdfiumApi` function pointers is serialized through `PDFIUM_GLOBAL`.
unsafe impl Send for PdfiumApi {}
unsafe impl Sync for PdfiumApi {}

struct PdfiumGlobalState {
    loaded: Option<(PathBuf, Arc<PdfiumApi>)>,
}

static PDFIUM_GLOBAL: OnceLock<Mutex<PdfiumGlobalState>> = OnceLock::new();

fn global_mutex() -> &'static Mutex<PdfiumGlobalState> {
    PDFIUM_GLOBAL.get_or_init(|| Mutex::new(PdfiumGlobalState { loaded: None }))
}

macro_rules! load_sym {
    ($lib:expr, $name:expr, $ty:ty) => {{
        // SAFETY: Caller ensures `$ty` matches PDFium's C ABI signature.
        let sym: libloading::Symbol<$ty> = unsafe { $lib.get($name.as_bytes()) }
            .map_err(|e| format!("Missing PDFium symbol `{}`: {e}", $name.trim_end_matches('\0')))?;
        *sym
    }};
}

impl PdfiumApi {
    fn load(path: &Path) -> Result<Self, String> {
        // SAFETY: Loads a trusted PDFium shared library found via explicit search order.
        let lib = unsafe { Library::new(path) }
            .map_err(|e| format!("Failed to load PDFium library at {}: {e}", path.display()))?;

        let fpdf_init_library = load_sym!(lib, "FPDF_InitLibrary\0", unsafe extern "C" fn());
        let fpdf_load_mem_document = load_sym!(
            lib,
            "FPDF_LoadMemDocument\0",
            unsafe extern "C" fn(*const c_void, c_int, *const c_char) -> FpdfDoc
        );
        let fpdf_close_document =
            load_sym!(lib, "FPDF_CloseDocument\0", unsafe extern "C" fn(FpdfDoc));
        let fpdf_get_last_error =
            load_sym!(lib, "FPDF_GetLastError\0", unsafe extern "C" fn() -> u32);
        let fpdf_get_page_count = load_sym!(
            lib,
            "FPDF_GetPageCount\0",
            unsafe extern "C" fn(FpdfDoc) -> c_int
        );
        let fpdf_load_page = load_sym!(
            lib,
            "FPDF_LoadPage\0",
            unsafe extern "C" fn(FpdfDoc, c_int) -> FpdfPage
        );
        let fpdf_close_page = load_sym!(lib, "FPDF_ClosePage\0", unsafe extern "C" fn(FpdfPage));
        let fpdf_get_page_width_f = load_sym!(
            lib,
            "FPDF_GetPageWidthF\0",
            unsafe extern "C" fn(FpdfPage) -> c_float
        );
        let fpdf_get_page_height_f = load_sym!(
            lib,
            "FPDF_GetPageHeightF\0",
            unsafe extern "C" fn(FpdfPage) -> c_float
        );
        let fpdf_bitmap_create_ex = load_sym!(
            lib,
            "FPDFBitmap_CreateEx\0",
            unsafe extern "C" fn(c_int, c_int, c_int, *mut c_void, c_int) -> FpdfBitmap
        );
        let fpdf_bitmap_fill_rect = load_sym!(
            lib,
            "FPDFBitmap_FillRect\0",
            unsafe extern "C" fn(FpdfBitmap, c_int, c_int, c_int, c_int, u32) -> c_int
        );
        let fpdf_bitmap_destroy =
            load_sym!(lib, "FPDFBitmap_Destroy\0", unsafe extern "C" fn(FpdfBitmap));
        let fpdf_render_page_bitmap = load_sym!(
            lib,
            "FPDF_RenderPageBitmap\0",
            unsafe extern "C" fn(FpdfBitmap, FpdfPage, c_int, c_int, c_int, c_int, c_int, c_int)
        );

        Ok(Self {
            _library: lib,
            fpdf_init_library,
            fpdf_load_mem_document,
            fpdf_close_document,
            fpdf_get_last_error,
            fpdf_get_page_count,
            fpdf_load_page,
            fpdf_close_page,
            fpdf_get_page_width_f,
            fpdf_get_page_height_f,
            fpdf_bitmap_create_ex,
            fpdf_bitmap_fill_rect,
            fpdf_bitmap_destroy,
            fpdf_render_page_bitmap,
        })
    }
}

struct DocGuard<'a> {
    api: &'a PdfiumApi,
    doc: FpdfDoc,
}
impl Drop for DocGuard<'_> {
    fn drop(&mut self) {
        if !self.doc.is_null() {
            // SAFETY: Caller holds `PDFIUM_GLOBAL` mutex; `doc` is valid and closed once.
            unsafe { (self.api.fpdf_close_document)(self.doc) };
        }
    }
}

struct PageGuard<'a> {
    api: &'a PdfiumApi,
    page: FpdfPage,
}
impl Drop for PageGuard<'_> {
    fn drop(&mut self) {
        if !self.page.is_null() {
            // SAFETY: Caller holds `PDFIUM_GLOBAL` mutex; `page` is valid and closed once.
            unsafe { (self.api.fpdf_close_page)(self.page) };
        }
    }
}

struct BitmapGuard<'a> {
    api: &'a PdfiumApi,
    bm: FpdfBitmap,
}
impl Drop for BitmapGuard<'_> {
    fn drop(&mut self) {
        if !self.bm.is_null() {
            // SAFETY: Caller holds `PDFIUM_GLOBAL` mutex; `bm` is valid and destroyed once.
            unsafe { (self.api.fpdf_bitmap_destroy)(self.bm) };
        }
    }
}

#[cfg(target_os = "windows")]
fn system_pdfium_names() -> &'static [&'static str] {
    &["pdfium.dll"]
}

#[cfg(target_os = "macos")]
fn system_pdfium_names() -> &'static [&'static str] {
    &["libpdfium.dylib"]
}

#[cfg(not(any(target_os = "windows", target_os = "macos")))]
fn system_pdfium_names() -> &'static [&'static str] {
    &["libpdfium.so", "libpdfium.so.1"]
}

fn find_pypdfium2_in_dir(root: &Path, names: &[&str]) -> Option<PathBuf> {
    if !root.is_dir() {
        return None;
    }
    let mut stack = vec![(root.to_path_buf(), 0usize)];
    let mut seen = 0usize;
    while let Some((dir, depth)) = stack.pop() {
        if depth > MAX_UV_SEARCH_DEPTH || seen >= MAX_UV_SEARCH_ENTRIES {
            continue;
        }
        let Ok(rd) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in rd.flatten() {
            seen += 1;
            if seen > MAX_UV_SEARCH_ENTRIES {
                break;
            }
            let p = entry.path();
            let file_name = entry.file_name();
            let name_s = file_name.to_string_lossy();
            if p.is_dir() {
                if name_s == "pypdfium2_raw" {
                    for lib_name in names {
                        let cand = p.join(lib_name);
                        if cand.is_file() {
                            return Some(cand);
                        }
                    }
                } else if depth < MAX_UV_SEARCH_DEPTH {
                    stack.push((p, depth + 1));
                }
            }
        }
    }
    None
}

fn candidate_pdfium_paths() -> Vec<(PathBuf, bool)> {
    // `(path, is_bare_system_name)`
    let names = system_pdfium_names();
    let mut out = Vec::new();

    if let Ok(env_path) = env::var("PAPERFORGE_PDFIUM_PATH") {
        let trimmed = env_path.trim();
        if !trimmed.is_empty() {
            let p = PathBuf::from(trimmed);
            if p.is_dir() {
                for n in names {
                    out.push((p.join(n), false));
                }
            } else {
                out.push((p, false));
            }
        }
    }

    if let Ok(exe) = env::current_exe() {
        if let Some(dir) = exe.parent() {
            for n in names {
                out.push((dir.join(n), false));
            }
        }
    }

    if let Some(home) = paperforge_home_dir() {
        let bin_dir = home.join("bin");
        for n in names {
            out.push((bin_dir.join(n), false));
        }
        let uv_root = home.join("runtime").join(".bootstrap-uv");
        if let Some(found) = find_pypdfium2_in_dir(&uv_root, names) {
            out.push((found, false));
        }
    }

    for n in names {
        out.push((PathBuf::from(n), true));
    }
    out
}

/// Return the resolved PDFium shared library path on disk without loading it.
pub fn probe_pdfium_path() -> Option<PathBuf> {
    for (cand, is_bare) in candidate_pdfium_paths() {
        if is_bare {
            if cand.is_file() {
                return Some(cand);
            }
        } else if cand.is_file() {
            return Some(cand);
        }
    }
    None
}

fn ensure_pdfium_loaded_locked(state: &mut PdfiumGlobalState) -> Result<Arc<PdfiumApi>, String> {
    if let Some((_, ref api)) = state.loaded {
        return Ok(Arc::clone(api));
    }
    let cands = candidate_pdfium_paths();
    let mut searched = Vec::with_capacity(cands.len());
    let mut last_err: Option<String> = None;

    for (cand, is_bare) in cands {
        searched.push(cand.display().to_string());
        if !is_bare && !cand.is_file() {
            continue;
        }
        match PdfiumApi::load(&cand) {
            Ok(api) => {
                // SAFETY: Protected by `PDFIUM_GLOBAL` mutex; initialized once per process load.
                unsafe { (api.fpdf_init_library)() };
                let arc = Arc::new(api);
                state.loaded = Some((cand, Arc::clone(&arc)));
                return Ok(arc);
            }
            Err(e) => {
                last_err = Some(e);
            }
        }
    }

    let detail = last_err
        .map(|e| format!("last_error={e}; "))
        .unwrap_or_default();
    Err(format!(
        "PDFIUM_UNAVAILABLE: PDFium shared library not found ({detail}searched: {})",
        searched.join(", ")
    ))
}

const HARD_MAX_EDGE_PX: u32 = 8192;

#[inline]
fn effective_render_max_edge_px(max_edge_px: u32) -> u32 {
    if max_edge_px == 0 {
        HARD_MAX_EDGE_PX
    } else {
        max_edge_px.min(HARD_MAX_EDGE_PX)
    }
}

/// Render a full PDF page or normalized `[x0, y0, x1, y1]` region to tight RGBA8 pixels.
///
/// Uses dynamic `libpdfium` serialized behind a process-global mutex.
/// Returns `Err("PDFIUM_UNAVAILABLE: ...")` cleanly if `libpdfium` is absent.
pub fn render_pdf_region_rgba(
    pdf_path: &Path,
    page_1based: u32,
    norm_bbox: Option<[f64; 4]>,
    dpi: u32,
    max_edge_px: u32,
) -> Result<(u32, u32, Vec<u8>), String> {
    if page_1based < 1 {
        return Err("page must be >= 1".to_string());
    }
    let md = fs::metadata(pdf_path)
        .map_err(|e| format!("Failed to stat PDF {}: {e}", pdf_path.display()))?;
    if !md.is_file() {
        return Err(format!("PDF path is not a file: {}", pdf_path.display()));
    }
    if md.len() == 0 {
        return Err(format!("PDF file is empty: {}", pdf_path.display()));
    }
    if md.len() > MAX_PDF_BYTES_FOR_MEM_LOAD {
        return Err(format!(
            "PDF exceeds maximum in-memory render size ({} bytes): {}",
            md.len(),
            pdf_path.display()
        ));
    }

    let crop = if let Some([x0, y0, x1, y1]) = norm_bbox {
        if ![x0, y0, x1, y1].iter().all(|v| v.is_finite()) {
            return Err("bbox coordinates must be finite".to_string());
        }
        let cx0 = x0.clamp(0.0, 1.0);
        let cy0 = y0.clamp(0.0, 1.0);
        let cx1 = x1.clamp(0.0, 1.0);
        let cy1 = y1.clamp(0.0, 1.0);
        if cx1 <= cx0 || cy1 <= cy0 {
            return Err("bbox must satisfy x1 > x0 and y1 > y0".to_string());
        }
        [cx0, cy0, cx1, cy1]
    } else {
        [0.0, 0.0, 1.0, 1.0]
    };

    let pdf_bytes = fs::read(pdf_path)
        .map_err(|e| format!("Failed to read PDF {}: {e}", pdf_path.display()))?;
    let clamped_dpi = dpi.clamp(36, 600) as f64;
    let base_scale = clamped_dpi / 72.0;

    let mut guard = lock_or_recover(global_mutex());
    let api = ensure_pdfium_loaded_locked(&mut guard)?;

    let doc = unsafe {
        (api.fpdf_load_mem_document)(
            pdf_bytes.as_ptr().cast::<c_void>(),
            pdf_bytes.len() as c_int,
            std::ptr::null(),
        )
    };
    if doc.is_null() {
        let code = unsafe { (api.fpdf_get_last_error)() };
        return Err(format!(
            "Failed to open PDF {} (PDFium error code {code})",
            pdf_path.display()
        ));
    }
    let doc_guard = DocGuard { api: &api, doc };

    let page_count = unsafe { (api.fpdf_get_page_count)(doc_guard.doc) };
    if page_count <= 0 {
        return Err(format!("PDF has no pages: {}", pdf_path.display()));
    }
    let page_idx = (page_1based - 1) as c_int;
    if page_idx >= page_count {
        return Err(format!(
            "Page {page_1based} exceeds PDF page count {page_count}"
        ));
    }

    let page = unsafe { (api.fpdf_load_page)(doc_guard.doc, page_idx) };
    if page.is_null() {
        return Err(format!("Failed to load PDF page {page_1based}"));
    }
    let page_guard = PageGuard { api: &api, page };

    let page_w_pt = unsafe { (api.fpdf_get_page_width_f)(page_guard.page) } as f64;
    let page_h_pt = unsafe { (api.fpdf_get_page_height_f)(page_guard.page) } as f64;
    if !page_w_pt.is_finite() || !page_h_pt.is_finite() || page_w_pt <= 0.0 || page_h_pt <= 0.0 {
        return Err(format!("Invalid PDF page dimensions on page {page_1based}"));
    }

    let crop_frac_w = (crop[2] - crop[0]).max(1e-6);
    let crop_frac_h = (crop[3] - crop[1]).max(1e-6);
    let mut scale = base_scale;
    let effective_max_edge = effective_render_max_edge_px(max_edge_px);
    let est_w = page_w_pt * crop_frac_w * scale;
    let est_h = page_h_pt * crop_frac_h * scale;
    let max_est = est_w.max(est_h);
    if max_est > effective_max_edge as f64 {
        scale *= (effective_max_edge as f64) / max_est;
    }

    let full_w = ((page_w_pt * scale).round() as i32).max(1);
    let full_h = ((page_h_pt * scale).round() as i32).max(1);
    let start_x = -((crop[0] * page_w_pt * scale).round() as i32);
    let start_y = -((crop[1] * page_h_pt * scale).round() as i32);
    let out_w = ((page_w_pt * crop_frac_w * scale).round() as i32).max(1);
    let out_h = ((page_h_pt * crop_frac_h * scale).round() as i32).max(1);

    // Match the proven PaperForge-ocr FPDFBitmap_BGR + FPDF_REVERSE_BYTE_ORDER pattern -> RGB.
    let stride = ((out_w * 3) + 3) & !3;
    let buf_len = (stride as usize)
        .checked_mul(out_h as usize)
        .ok_or_else(|| "Rendered bitmap dimensions overflow".to_string())?;
    let mut bgr_buf = vec![255_u8; buf_len];

    let bm = unsafe {
        (api.fpdf_bitmap_create_ex)(
            out_w,
            out_h,
            FPDF_BITMAP_BGR,
            bgr_buf.as_mut_ptr().cast::<c_void>(),
            stride,
        )
    };
    if bm.is_null() {
        return Err(format!("Failed to create PDFium bitmap ({out_w}x{out_h})"));
    }
    let bm_guard = BitmapGuard { api: &api, bm };

    unsafe {
        let _ = (api.fpdf_bitmap_fill_rect)(bm_guard.bm, 0, 0, out_w, out_h, 0xFFFF_FFFF);
        (api.fpdf_render_page_bitmap)(
            bm_guard.bm,
            page_guard.page,
            start_x,
            start_y,
            full_w,
            full_h,
            0,
            FPDF_ANNOT | FPDF_REVERSE_BYTE_ORDER,
        );
    }
    drop(bm_guard);
    drop(page_guard);
    drop(doc_guard);

    let mut rgba = Vec::with_capacity((out_w as usize) * (out_h as usize) * 4);
    for row in 0..(out_h as usize) {
        let row_start = row * (stride as usize);
        let row_bytes = &bgr_buf[row_start..row_start + (out_w as usize) * 3];
        for px in row_bytes.chunks_exact(3) {
            rgba.push(px[0]);
            rgba.push(px[1]);
            rgba.push(px[2]);
            rgba.push(255);
        }
    }

    Ok((out_w as u32, out_h as u32, rgba))
}

fn crc32_ieee(bytes: &[u8]) -> u32 {
    static TABLE: OnceLock<[u32; 256]> = OnceLock::new();
    let table = TABLE.get_or_init(|| {
        let mut t = [0u32; 256];
        for i in 0..256u32 {
            let mut c = i;
            for _ in 0..8 {
                if (c & 1) != 0 {
                    c = 0xEDB8_8320 ^ (c >> 1);
                } else {
                    c >>= 1;
                }
            }
            t[i as usize] = c;
        }
        t
    });
    let mut crc = 0xFFFF_FFFFu32;
    for &b in bytes {
        let idx = ((crc ^ (b as u32)) & 0xFF) as usize;
        crc = table[idx] ^ (crc >> 8);
    }
    !crc
}

fn write_png_chunk(out: &mut Vec<u8>, chunk_type: &[u8; 4], data: &[u8]) {
    out.extend_from_slice(&(data.len() as u32).to_be_bytes());
    let start = out.len();
    out.extend_from_slice(chunk_type);
    out.extend_from_slice(data);
    let crc = crc32_ieee(&out[start..]);
    out.extend_from_slice(&crc.to_be_bytes());
}

/// Pure-Rust RGBA8 -> PNG encoder using `flate2` zlib compression + IEEE CRC32.
pub fn encode_rgba_to_png(width: u32, height: u32, rgba: &[u8]) -> Result<Vec<u8>, String> {
    if width == 0 || height == 0 {
        return Err("PNG width and height must be > 0".to_string());
    }
    let expected = (width as usize)
        .checked_mul(height as usize)
        .and_then(|n| n.checked_mul(4))
        .ok_or_else(|| "PNG buffer size overflow".to_string())?;
    if rgba.len() != expected {
        return Err(format!(
            "RGBA buffer length mismatch: expected {expected} bytes for {width}x{height}, got {}",
            rgba.len()
        ));
    }

    let row_bytes = (width as usize) * 4;
    let raw_len = (height as usize) * (row_bytes + 1);
    let mut raw_scanlines = Vec::with_capacity(raw_len);
    for y in 0..(height as usize) {
        raw_scanlines.push(0u8); // filter type 0 (None)
        let start = y * row_bytes;
        raw_scanlines.extend_from_slice(&rgba[start..start + row_bytes]);
    }

    let mut zlib = flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::fast());
    zlib.write_all(&raw_scanlines)
        .map_err(|e| format!("Failed to compress PNG scanlines: {e}"))?;
    let idat = zlib
        .finish()
        .map_err(|e| format!("Failed to finalize PNG zlib stream: {e}"))?;

    let mut png = Vec::with_capacity(8 + 25 + 12 + idat.len() + 12);
    png.extend_from_slice(b"\x89PNG\r\n\x1a\n");

    let mut ihdr = [0u8; 13];
    ihdr[0..4].copy_from_slice(&width.to_be_bytes());
    ihdr[4..8].copy_from_slice(&height.to_be_bytes());
    ihdr[8] = 8; // bit depth
    ihdr[9] = 6; // color type RGBA
    ihdr[10] = 0; // compression method
    ihdr[11] = 0; // filter method
    ihdr[12] = 0; // interlace none
    write_png_chunk(&mut png, b"IHDR", &ihdr);
    write_png_chunk(&mut png, b"IDAT", &idat);
    write_png_chunk(&mut png, b"IEND", &[]);
    Ok(png)
}

/// Pure-Rust RFC 4648 Base64 encoder (zero extra dependencies).
pub fn encode_base64(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    let mut chunks = input.chunks_exact(3);
    for c in &mut chunks {
        let n = ((c[0] as u32) << 16) | ((c[1] as u32) << 8) | (c[2] as u32);
        out.push(TABLE[((n >> 18) & 0x3F) as usize] as char);
        out.push(TABLE[((n >> 12) & 0x3F) as usize] as char);
        out.push(TABLE[((n >> 6) & 0x3F) as usize] as char);
        out.push(TABLE[(n & 0x3F) as usize] as char);
    }
    match chunks.remainder() {
        [a] => {
            let n = (*a as u32) << 16;
            out.push(TABLE[((n >> 18) & 0x3F) as usize] as char);
            out.push(TABLE[((n >> 12) & 0x3F) as usize] as char);
            out.push('=');
            out.push('=');
        }
        [a, b] => {
            let n = ((*a as u32) << 16) | ((*b as u32) << 8);
            out.push(TABLE[((n >> 18) & 0x3F) as usize] as char);
            out.push(TABLE[((n >> 12) & 0x3F) as usize] as char);
            out.push(TABLE[((n >> 6) & 0x3F) as usize] as char);
            out.push('=');
        }
        _ => {}
    }
    out
}

/// Render a normalized `[x0, y0, x1, y1]` region at 200 DPI, encode as JPEG (quality 88),
/// and write atomically to `out_jpg`.
pub fn crop_area_jpeg_native(
    pdf_path: &Path,
    page_1based: u32,
    norm_rect: [f64; 4],
    out_jpg: &Path,
) -> Result<(u32, u32), String> {
    let (w, h, rgba) = render_pdf_region_rgba(
        pdf_path,
        page_1based,
        Some(norm_rect),
        DEFAULT_AREA_CROP_DPI,
        DEFAULT_MAX_EDGE_PX,
    )?;
    let mut rgb = Vec::with_capacity((w as usize) * (h as usize) * 3);
    for px in rgba.chunks_exact(4) {
        rgb.push(px[0]);
        rgb.push(px[1]);
        rgb.push(px[2]);
    }
    let mut jpg_bytes = Vec::new();
    let encoder = JpegEncoder::new(&mut jpg_bytes, DEFAULT_AREA_JPEG_QUALITY);
    encoder
        .encode(&rgb, w as u16, h as u16, ColorType::Rgb)
        .map_err(|e| format!("JPEG encode failed: {e}"))?;
    if let Some(parent) = out_jpg.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("Failed to create JPEG parent dir: {e}"))?;
    }
    atomic_write_bytes(out_jpg, &jpg_bytes)
        .map_err(|e| format!("Failed to write JPEG {}: {e}", out_jpg.display()))?;
    Ok((w, h))
}

fn png_dimensions_from_bytes(bytes: &[u8]) -> Option<(u32, u32)> {
    if bytes.len() < 24 || &bytes[0..8] != b"\x89PNG\r\n\x1a\n" || &bytes[12..16] != b"IHDR" {
        return None;
    }
    let w = u32::from_be_bytes([bytes[16], bytes[17], bytes[18], bytes[19]]);
    let h = u32::from_be_bytes([bytes[20], bytes[21], bytes[22], bytes[23]]);
    Some((w, h))
}

fn inventory_entry_id(entry: &Map<String, Value>, kind: &str) -> String {
    for key in ["figure_id", "table_id", "object_id", "id", "label", "object_label"] {
        if let Some(s) = entry.get(key).and_then(Value::as_str).map(str::trim) {
            if !s.is_empty() {
                return s.to_string();
            }
        }
    }
    for key in ["number", "figure_number", "table_number"] {
        if let Some(v) = entry.get(key) {
            let s = match v {
                Value::String(s) => s.trim().to_string(),
                Value::Number(n) => n.to_string(),
                _ => String::new(),
            };
            if !s.is_empty() {
                return format!("{kind}_{s}");
            }
        }
    }
    String::new()
}

fn find_ocr_object_entry(ocr_dir: &Path, object_id: &str) -> Option<(Map<String, Value>, &'static str)> {
    let target_norm = object_id.trim().to_ascii_lowercase().replace(' ', "_");
    let target_parsed = parse_object_id(object_id);

    let sources: [(Option<PathBuf>, &[&str], &str); 2] = [
        (
            ocr_artifact::resolve_figure_inventory(ocr_dir),
            &["matched_figures", "figures"],
            "figure",
        ),
        (
            ocr_artifact::resolve_table_inventory(ocr_dir),
            &["matched_tables", "tables"],
            "table",
        ),
    ];

    for (inv_opt, list_keys, kind) in sources {
        let Some(inv_path) = inv_opt else {
            continue;
        };
        let Ok(raw) = fs::read_to_string(&inv_path) else {
            continue;
        };
        let Ok(val) = serde_json::from_str::<Value>(&raw) else {
            continue;
        };
        for list_key in list_keys {
            let Some(entries) = val.get(*list_key).and_then(Value::as_array) else {
                continue;
            };
            for item in entries {
                let Some(obj) = item.as_object() else {
                    continue;
                };
                let eid = inventory_entry_id(obj, kind).to_ascii_lowercase();
                let elabel = obj
                    .get("label")
                    .or_else(|| obj.get("object_label"))
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .trim()
                    .to_ascii_lowercase()
                    .replace(' ', "_");
                if (!eid.is_empty() && eid == target_norm)
                    || (!elabel.is_empty() && elabel == target_norm)
                {
                    return Some((obj.clone(), kind));
                }
                if let Some(ref tp) = target_parsed {
                    let ep = parse_object_id(&eid).or_else(|| parse_object_id(&elabel));
                    if ep.as_ref() == Some(tp) {
                        return Some((obj.clone(), kind));
                    }
                }
            }
        }
    }
    None
}

fn resolve_ocr_crop_file(vault_root: &Path, ocr_dir: &Path, entry: &Map<String, Value>) -> Option<PathBuf> {
    for field in ["crop_path", "image_path", "asset_path", "img_path", "file"] {
        let Some(raw) = entry.get(field).and_then(Value::as_str).map(str::trim) else {
            continue;
        };
        if raw.is_empty() {
            continue;
        }
        let p = Path::new(raw);
        let cands: Vec<PathBuf> = if p.is_absolute() {
            vec![p.to_path_buf()]
        } else {
            vec![
                ocr_dir.join(p),
                ocr_dir.join("assets").join(p),
                ocr_dir.join("crops").join(p),
                ocr_dir.join("images").join(p),
                vault_root.join(p),
            ]
        };
        for cand in cands {
            if !cand.is_file() {
                continue;
            }
            if let Some(canon) = canonical_inside_root(&cand, ocr_dir)
                .or_else(|| canonical_inside_root(&cand, vault_root))
            {
                if canon.is_file() {
                    return Some(canon);
                }
            }
        }
    }
    None
}

fn resolve_pdf_locator(vault_root: &Path, paths: &Map<String, Value>, paper_key: &str) -> String {
    let mut pdf_locator = String::new();
    if let Some(engine_str) = paths.get("paperforge").and_then(Value::as_str) {
        let db_path = Path::new(engine_str).join("indexes").join("paperforge.db");
        if let Some(conn) = open_readonly_db(&db_path) {
            if table_exists(&conn, "papers") {
                let cols = table_columns(&conn, "papers");
                if cols.iter().any(|c| c == "pdf_path") {
                    if let Ok(pp) = conn.query_row(
                        "SELECT COALESCE(CAST(pdf_path AS TEXT), '') FROM papers WHERE zotero_key = ?1 LIMIT 1",
                        [paper_key],
                        |r| r.get::<_, String>(0),
                    ) {
                        pdf_locator = pp.trim().to_string();
                    }
                }
            }
        }
    }
    if pdf_locator.is_empty() {
        if let Some(idx_str) = paths.get("index").and_then(Value::as_str) {
            if let Ok(raw) = fs::read_to_string(idx_str) {
                if let Ok(val) = serde_json::from_str::<Value>(&raw) {
                    let items: &[Value] = match &val {
                        Value::Object(m) => m
                            .get("items")
                            .and_then(Value::as_array)
                            .map(Vec::as_slice)
                            .unwrap_or(&[]),
                        Value::Array(a) => a.as_slice(),
                        _ => &[],
                    };
                    if let Some(obj) = items
                        .iter()
                        .filter_map(Value::as_object)
                        .find(|o| o.get("zotero_key").and_then(Value::as_str) == Some(paper_key))
                    {
                        if let Some(s) = obj.get("pdf_path").and_then(Value::as_str) {
                            pdf_locator = s.trim().to_string();
                        }
                    }
                }
            }
        }
    }
    let _ = vault_root;
    pdf_locator
}

fn entry_bbox_norm(entry: &Map<String, Value>) -> Value {
    for k in ["norm_bbox", "bbox_norm", "bbox", "cluster_bbox", "crop_bbox"] {
        if let Some(v) = entry.get(k) {
            if let Some(arr) = v.as_array() {
                if arr.len() == 4 {
                    return v.clone();
                }
            }
        }
    }
    Value::Null
}

fn load_grounding_index(ocr_dir: &Path) -> GroundingIndex {
    let blocks = ocr_artifact::resolve_structured_blocks(ocr_dir)
        .and_then(|p| load_blocks_jsonl(&p).ok())
        .unwrap_or_default();
    let mut objects = Vec::new();
    if let Some(fp) = ocr_artifact::resolve_figure_inventory(ocr_dir) {
        if let Ok(v) = load_inventory_json(&fp, ObjectKind::Figure) {
            objects.extend(v);
        }
    }
    if let Some(tp) = ocr_artifact::resolve_table_inventory(ocr_dir) {
        if let Ok(v) = load_inventory_json(&tp, ObjectKind::Table) {
            objects.extend(v);
        }
    }
    GroundingIndex::build(blocks, objects)
}

/// Native `view-pdf` handler: serves OCR figure/table PNG crop when present on disk,
/// otherwise renders the target object/region/page via dynamic `libpdfium`.
pub fn handle_view_pdf_native(
    vault: &Path,
    paper_key: &str,
    object_id: Option<&str>,
    page: Option<u32>,
    bbox: Option<[f64; 4]>,
    dpi: u32,
) -> Result<Value, String> {
    let raw_key = paper_key.trim();
    if raw_key.is_empty() || raw_key.contains('\0') {
        return Err("Invalid paper_key".to_string());
    }
    let vault_root = strip_verbatim_prefix(
        &fs::canonicalize(vault).map_err(|e| format!("Invalid vault path: {e}"))?,
    );
    let resolved_key = match crate::board_ops::resolve_paper_native(&vault_root, raw_key) {
        Ok(r) => r.zotero_key,
        Err(_) => raw_key.to_string(),
    };
    let key = resolved_key.trim();
    if key.is_empty()
        || key.contains('\0')
        || key.contains('/')
        || key.contains('\\')
        || key == "."
        || key == ".."
        || key.contains("..")
    {
        return Err("Invalid paper_key".to_string());
    }
    let cfg = load_canonical_config(&vault_root)
        .map_err(|e| format!("Failed to load vault config: {}", e.code()))?;
    let paths = resolve_vault_paths(&vault_root, &cfg.doc);
    let ocr_root = paths
        .get("ocr")
        .and_then(Value::as_str)
        .map(PathBuf::from)
        .unwrap_or_else(|| vault_root.join(".paperforge").join("ocr"));
    let ocr_dir = ocr_root.join(key);
    let clean_obj = object_id.map(str::trim).unwrap_or("");
    let clamped_dpi = dpi.clamp(72, 300);

    // 1. OCR crop fast-path: zero PDFium dependency, reads PNG straight from disk.
    if !clean_obj.is_empty() {
        if let Some((entry, kind)) = find_ocr_object_entry(&ocr_dir, clean_obj) {
            if let Some(crop_file) = resolve_ocr_crop_file(&vault_root, &ocr_dir, &entry) {
                let png_bytes = fs::read(&crop_file)
                    .map_err(|e| format!("Failed to read OCR crop {}: {e}", crop_file.display()))?;
                if let Some((w, h)) = png_dimensions_from_bytes(&png_bytes) {
                    let obj_id = {
                        let id = inventory_entry_id(&entry, kind);
                        if id.is_empty() {
                            clean_obj.to_string()
                        } else {
                            id
                        }
                    };
                    let page_no = entry
                        .get("page")
                        .and_then(Value::as_u64)
                        .map(|n| n as u32)
                        .or(page)
                        .unwrap_or(1);
                    let caption = entry
                        .get("caption_text")
                        .or_else(|| entry.get("caption"))
                        .or_else(|| entry.get("text"))
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string();
                    return Ok(json!({
                        "paper_key": key,
                        "source": "ocr_crop",
                        "object_id": obj_id,
                        "page": page_no,
                        "bbox": entry_bbox_norm(&entry),
                        "caption": caption,
                        "mime_type": "image/png",
                        "width": w,
                        "height": h,
                        "base64_png": encode_base64(&png_bytes),
                    }));
                }
            }
        }
    }

    // 2. Resolve canonical PDF path for dynamic PDFium rendering.
    let pdf_locator = resolve_pdf_locator(&vault_root, &paths, key);
    let pdf_opt = resolve_pdf_for_key(&vault_root, &paths, key, &pdf_locator)
        .map_err(|_| format!("PDF locator requires Zotero base attachment resolution for {key}"))?;
    let Some((pdf_abs, _, _, _)) = pdf_opt else {
        return Err(format!("Canonical PDF not found for {key}"));
    };
    if !pdf_abs.is_file() {
        return Err(format!("Canonical PDF not found for {key}"));
    }

    let (target_page, target_bbox, resolved_obj_id, caption, render_dpi) = if !clean_obj.is_empty() {
        let index = load_grounding_index(&ocr_dir);
        let grounded = index
            .ground_object(clean_obj, page)
            .map_err(|e| format!("Failed to locate object '{clean_obj}' for {key}: {e}"))?;
        let rect = grounded
            .rects
            .first()
            .copied()
            .or(grounded.block_bbox)
            .ok_or_else(|| format!("Object '{clean_obj}' has no bounding box in OCR inventory"))?;
        (
            grounded.page.max(1),
            Some(rect),
            if grounded.figure_id.is_empty() {
                clean_obj.to_string()
            } else {
                grounded.figure_id
            },
            grounded.matched_text,
            clamped_dpi.max(180),
        )
    } else {
        let Some(p) = page.filter(|&n| n >= 1) else {
            return Err("Provide either object_id or a 1-based page number >= 1".to_string());
        };
        (p, bbox, String::new(), String::new(), clamped_dpi)
    };

    let (w, h, rgba) = render_pdf_region_rgba(
        &pdf_abs,
        target_page,
        target_bbox,
        render_dpi,
        DEFAULT_MAX_EDGE_PX,
    )?;
    let png_bytes = encode_rgba_to_png(w, h, &rgba)?;
    let bbox_json = target_bbox
        .map(|[x0, y0, x1, y1]| {
            let r4 = |v: f64| (v * 10_000.0).round() / 10_000.0;
            json!([r4(x0), r4(y0), r4(x1), r4(y1)])
        })
        .unwrap_or(Value::Null);

    Ok(json!({
        "paper_key": key,
        "source": "pdf_render",
        "object_id": resolved_obj_id,
        "page": target_page,
        "bbox": bbox_json,
        "caption": caption,
        "mime_type": "image/png",
        "width": w,
        "height": h,
        "base64_png": encode_base64(&png_bytes),
    }))
}

fn parse_bbox_str(raw: &str) -> Result<[f64; 4], String> {
    let parts: Vec<&str> = raw
        .split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect();
    if parts.len() != 4 {
        return Err("--bbox must be 4 comma-separated floats x0,y0,x1,y1".to_string());
    }
    let mut vals = [0.0f64; 4];
    for (i, p) in parts.iter().enumerate() {
        vals[i] = p
            .parse::<f64>()
            .map_err(|_| format!("Invalid bbox coordinate '{p}'"))?;
    }
    Ok(vals)
}

/// CLI handler for `paperforge view-pdf [--object-id X] [--page N] [--bbox x0,y0,x1,y1] [--dpi D] [--json] [--] <key>`.
pub fn try_handle_view_pdf_cli(vault: &Path, argv: &[String]) -> Option<(i32, String, String)> {
    if argv.first().map(String::as_str) != Some("view-pdf") {
        return None;
    }
    let mut object_id: Option<String> = None;
    let mut page: Option<u32> = None;
    let mut bbox: Option<[f64; 4]> = None;
    let mut dpi: u32 = 150;
    let mut json_output = false;
    let mut paper_key: Option<String> = None;

    let mut i = 1usize;
    let mut after_double_dash = false;
    while i < argv.len() {
        let a = &argv[i];
        if !after_double_dash && a == "--" {
            after_double_dash = true;
            i += 1;
            continue;
        }
        if !after_double_dash {
            if a == "--json" {
                json_output = true;
                i += 1;
                continue;
            }
            if a == "--object-id" {
                object_id = argv.get(i + 1).cloned();
                i += 2;
                continue;
            }
            if let Some(rest) = a.strip_prefix("--object-id=") {
                object_id = Some(rest.to_string());
                i += 1;
                continue;
            }
            if a == "--page" {
                let raw = argv.get(i + 1).map(String::as_str).unwrap_or("");
                match raw.trim().parse::<u32>() {
                    Ok(p) => page = Some(p),
                    Err(_) => {
                        let out = pf_err("view-pdf", "VALIDATION_ERROR", "Invalid --page value", json!({}), &[]);
                        return Some((1, format!("{out}\n"), String::new()));
                    }
                }
                i += 2;
                continue;
            }
            if let Some(rest) = a.strip_prefix("--page=") {
                match rest.trim().parse::<u32>() {
                    Ok(p) => page = Some(p),
                    Err(_) => {
                        let out = pf_err("view-pdf", "VALIDATION_ERROR", "Invalid --page value", json!({}), &[]);
                        return Some((1, format!("{out}\n"), String::new()));
                    }
                }
                i += 1;
                continue;
            }
            if a == "--bbox" {
                let raw = argv.get(i + 1).map(String::as_str).unwrap_or("");
                match parse_bbox_str(raw) {
                    Ok(b) => bbox = Some(b),
                    Err(e) => {
                        let out = pf_err("view-pdf", "VALIDATION_ERROR", &e, json!({}), &[]);
                        return Some((1, format!("{out}\n"), String::new()));
                    }
                }
                i += 2;
                continue;
            }
            if let Some(rest) = a.strip_prefix("--bbox=") {
                match parse_bbox_str(rest) {
                    Ok(b) => bbox = Some(b),
                    Err(e) => {
                        let out = pf_err("view-pdf", "VALIDATION_ERROR", &e, json!({}), &[]);
                        return Some((1, format!("{out}\n"), String::new()));
                    }
                }
                i += 1;
                continue;
            }
            if a == "--dpi" {
                let raw = argv.get(i + 1).map(String::as_str).unwrap_or("150");
                dpi = raw.trim().parse::<u32>().unwrap_or(150);
                i += 2;
                continue;
            }
            if let Some(rest) = a.strip_prefix("--dpi=") {
                dpi = rest.trim().parse::<u32>().unwrap_or(150);
                i += 1;
                continue;
            }
            if a == "--vault" || a == "--vault-path" {
                i += 2;
                continue;
            }
            if a.starts_with("--vault=") || a.starts_with("--vault-path=") {
                i += 1;
                continue;
            }
            if a.starts_with('-') {
                i += 1;
                continue;
            }
        }
        if paper_key.is_none() {
            paper_key = Some(a.clone());
        }
        i += 1;
    }

    let Some(key) = paper_key.filter(|s| !s.trim().is_empty()) else {
        let out = pf_err("view-pdf", "VALIDATION_ERROR", "paper_key is required", json!({}), &[]);
        return Some((1, format!("{out}\n"), String::new()));
    };

    match handle_view_pdf_native(vault, &key, object_id.as_deref(), page, bbox, dpi) {
        Ok(data) => {
            if json_output {
                let out = pf_ok("view-pdf", data);
                Some((0, format!("{out}\n"), String::new()))
            } else {
                let line = format!(
                    "view-pdf: {} source={} page={} size={}x{}\n",
                    data.get("paper_key").and_then(Value::as_str).unwrap_or(""),
                    data.get("source").and_then(Value::as_str).unwrap_or(""),
                    data.get("page").and_then(Value::as_u64).unwrap_or(0),
                    data.get("width").and_then(Value::as_u64).unwrap_or(0),
                    data.get("height").and_then(Value::as_u64).unwrap_or(0),
                );
                Some((0, line, String::new()))
            }
        }
        Err(msg) => {
            let code = if msg.starts_with("PDFIUM_UNAVAILABLE") {
                "PDFIUM_UNAVAILABLE"
            } else {
                "VALIDATION_ERROR"
            };
            if json_output {
                let out = pf_err("view-pdf", code, &msg, json!({}), &[]);
                Some((1, format!("{out}\n"), String::new()))
            } else {
                Some((1, String::new(), format!("Error: {msg}\n")))
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Read;

    #[test]
    fn test_encode_rgba_to_png_valid_chunks_and_pixels() {
        let w = 2u32;
        let h = 2u32;
        let rgba: Vec<u8> = vec![
            255, 0, 0, 255, 0, 255, 0, 255, // row 0: red, green
            0, 0, 255, 255, 255, 255, 255, 128, // row 1: blue, semi-white
        ];
        let png = encode_rgba_to_png(w, h, &rgba).expect("encode png");
        assert_eq!(&png[0..8], b"\x89PNG\r\n\x1a\n");
        assert_eq!(png_dimensions_from_bytes(&png), Some((2, 2)));
        assert_eq!(&png[png.len() - 8..png.len() - 4], b"IEND");

        // Decompress IDAT chunk and confirm raw scanlines match filter=0 + RGBA rows
        let mut pos = 8usize;
        let mut idat_bytes = Vec::new();
        while pos + 8 <= png.len() {
            let len = u32::from_be_bytes([png[pos], png[pos + 1], png[pos + 2], png[pos + 3]]) as usize;
            let ctype = &png[pos + 4..pos + 8];
            let data = &png[pos + 8..pos + 8 + len];
            let crc_stored = u32::from_be_bytes([
                png[pos + 8 + len],
                png[pos + 9 + len],
                png[pos + 10 + len],
                png[pos + 11 + len],
            ]);
            let crc_calc = crc32_ieee(&png[pos + 4..pos + 8 + len]);
            assert_eq!(crc_stored, crc_calc, "CRC mismatch for chunk {:?}", ctype);
            if ctype == b"IDAT" {
                idat_bytes.extend_from_slice(data);
            }
            pos += 12 + len;
        }
        let mut dec = flate2::read::ZlibDecoder::new(idat_bytes.as_slice());
        let mut raw = Vec::new();
        dec.read_to_end(&mut raw).expect("zlib decode");
        assert_eq!(raw.len(), 2 * (1 + 8));
        assert_eq!(raw[0], 0);
        assert_eq!(&raw[1..9], &rgba[0..8]);
        assert_eq!(raw[9], 0);
        assert_eq!(&raw[10..18], &rgba[8..16]);
    }

    #[test]
    fn test_encode_base64_vectors() {
        assert_eq!(encode_base64(b""), "");
        assert_eq!(encode_base64(b"f"), "Zg==");
        assert_eq!(encode_base64(b"fo"), "Zm8=");
        assert_eq!(encode_base64(b"foo"), "Zm9v");
        assert_eq!(encode_base64(b"foobar"), "Zm9vYmFy");
    }

    #[test]
    fn test_jpeg_encoder_roundtrip_header() {
        let rgb = vec![120u8; 4 * 4 * 3];
        let mut out = Vec::new();
        let enc = JpegEncoder::new(&mut out, DEFAULT_AREA_JPEG_QUALITY);
        enc.encode(&rgb, 4, 4, ColorType::Rgb).expect("encode jpeg");
        assert!(out.len() > 20);
        assert_eq!(&out[0..2], &[0xFF, 0xD8]); // SOI
        assert_eq!(&out[out.len() - 2..], &[0xFF, 0xD9]); // EOI
    }

    #[test]
    fn test_view_pdf_ocr_crop_fast_path() {
        let tmp = std::env::temp_dir().join(format!(
            "pf_view_pdf_test_{}_{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        let ocr_dir = tmp.join(".paperforge").join("ocr").join("TESTKEY1");
        let assets_dir = ocr_dir.join("assets");
        let derived_dir = ocr_dir.join("derived");
        fs::create_dir_all(&assets_dir).unwrap();
        fs::create_dir_all(&derived_dir).unwrap();
        fs::create_dir_all(tmp.join(".paperforge").join("indexes")).unwrap();
        fs::write(
            tmp.join("paperforge.json"),
            r#"{"schema_version":2,"vault_config":{"system_dir":".paperforge"}}"#,
        )
        .unwrap();

        let crop_png = encode_rgba_to_png(3, 2, &vec![200u8; 3 * 2 * 4]).unwrap();
        let crop_path = assets_dir.join("fig_1.png");
        fs::write(&crop_path, &crop_png).unwrap();

        let fig_inv = json!({
            "matched_figures": [{
                "figure_id": "figure_1",
                "page": 3,
                "label": "Fig. 1",
                "crop_path": "assets/fig_1.png",
                "norm_bbox": [0.1, 0.2, 0.9, 0.6],
                "caption_text": "Overview of study design."
            }]
        });
        fs::write(
            derived_dir.join("figure_inventory.json"),
            serde_json::to_string_pretty(&fig_inv).unwrap(),
        )
        .unwrap();

        let res = handle_view_pdf_native(&tmp, "TESTKEY1", Some("Fig 1"), None, None, 150)
            .expect("ocr_crop fast path should succeed without PDFium");
        assert_eq!(res["paper_key"], "TESTKEY1");
        assert_eq!(res["source"], "ocr_crop");
        assert_eq!(res["object_id"], "figure_1");
        assert_eq!(res["page"], 3);
        assert_eq!(res["width"], 3);
        assert_eq!(res["height"], 2);
        assert_eq!(res["mime_type"], "image/png");
        assert_eq!(res["caption"], "Overview of study design.");
        assert_eq!(res["base64_png"], encode_base64(&crop_png));

        let argv = vec![
            "view-pdf".to_string(),
            "--object-id".to_string(),
            "Fig. 1".to_string(),
            "--json".to_string(),
            "--".to_string(),
            "TESTKEY1".to_string(),
        ];
        let (rc, stdout, stderr) = try_handle_view_pdf_cli(&tmp, &argv).expect("handled");
        assert_eq!(rc, 0, "stderr={stderr} stdout={stdout}");
        let parsed: Value = serde_json::from_str(stdout.trim()).unwrap();
        assert_eq!(parsed["ok"], true);
        assert_eq!(parsed["data"]["source"], "ocr_crop");

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn test_view_pdf_missing_pdf_returns_clean_error() {
        let tmp = std::env::temp_dir().join(format!(
            "pf_view_pdf_miss_{}",
            std::process::id()
        ));
        let _ = fs::create_dir_all(&tmp);
        fs::write(
            tmp.join("paperforge.json"),
            r#"{"schema_version":2,"vault_config":{"system_dir":".paperforge"}}"#,
        )
        .unwrap();
        let err = handle_view_pdf_native(&tmp, "NOKEY123", None, Some(1), None, 150)
            .expect_err("should fail cleanly");
        assert!(err.contains("Canonical PDF not found"));
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn test_view_pdf_resolves_doi_and_citation_key() {
        let tmp = std::env::temp_dir().join(format!(
            "pf_view_pdf_doi_test_{}_{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        let ocr_dir = tmp.join(".paperforge").join("ocr").join("DOIKEY01");
        let assets_dir = ocr_dir.join("assets");
        let derived_dir = ocr_dir.join("derived");
        let indexes_dir = tmp.join(".paperforge").join("indexes");
        fs::create_dir_all(&assets_dir).unwrap();
        fs::create_dir_all(&derived_dir).unwrap();
        fs::create_dir_all(&indexes_dir).unwrap();
        fs::write(
            tmp.join("paperforge.json"),
            r#"{"schema_version":2,"vault_config":{"system_dir":".paperforge"}}"#,
        )
        .unwrap();

        let conn = rusqlite::Connection::open(indexes_dir.join("paperforge.db")).unwrap();
        conn.execute_batch(
            "CREATE TABLE papers (
                zotero_key TEXT PRIMARY KEY,
                citation_key TEXT,
                title TEXT,
                year TEXT,
                doi TEXT,
                journal TEXT,
                first_author TEXT,
                domain TEXT,
                ocr_status TEXT,
                deep_reading_status TEXT,
                has_pdf INTEGER,
                main_note_path TEXT,
                paper_root TEXT,
                pdf_path TEXT
            );
            INSERT INTO papers VALUES (
                'DOIKEY01', 'doe2025vision', 'Vision Paper', '2025', '10.1038/s41586-025-99999-1',
                'Nature', 'Doe', 'CV', 'done', 'pending', 1, '', '', ''
            );",
        )
        .unwrap();
        drop(conn);

        let crop_png = encode_rgba_to_png(2, 2, &vec![180u8; 2 * 2 * 4]).unwrap();
        fs::write(assets_dir.join("fig_1.png"), &crop_png).unwrap();
        fs::write(
            derived_dir.join("figure_inventory.json"),
            serde_json::to_string_pretty(&json!({
                "matched_figures": [{
                    "figure_id": "figure_1",
                    "page": 2,
                    "label": "Fig. 1",
                    "crop_path": "assets/fig_1.png",
                    "norm_bbox": [0.1, 0.1, 0.8, 0.5],
                    "caption_text": "DOI figure crop."
                }]
            }))
            .unwrap(),
        )
        .unwrap();

        let res_doi = handle_view_pdf_native(
            &tmp,
            "10.1038/s41586-025-99999-1",
            Some("Fig. 1"),
            None,
            None,
            150,
        )
        .expect("DOI must resolve in handle_view_pdf_native");
        assert_eq!(res_doi["paper_key"], "DOIKEY01");
        assert_eq!(res_doi["source"], "ocr_crop");

        let res_ck = handle_view_pdf_native(&tmp, "doe2025vision", Some("Fig. 1"), None, None, 150)
            .expect("citation_key must resolve in handle_view_pdf_native");
        assert_eq!(res_ck["paper_key"], "DOIKEY01");
        assert_eq!(res_ck["source"], "ocr_crop");

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn render_max_edge_px_clamps_zero_and_oversized_to_hard_cap() {
        assert_eq!(effective_render_max_edge_px(0), 8192);
        assert_eq!(effective_render_max_edge_px(20_000), 8192);
        assert_eq!(effective_render_max_edge_px(1600), 1600);
    }
}
