//! Native OS keyring credential authority (`auth status | set | delete`).
//!
//! Matches `paperforge/credentials.py` and `paperforge/commands/auth.py` wire
//! contracts and OS keyring coordinates (`service = "paperforge"`,
//! `username = "<kind>:<profile>"`, default profile `"default"`).
//!
//! Zero external crate dependencies — compiles cleanly on Windows MSVC,
//! macOS Darwin (Intel & Apple Silicon), and static Linux `musl` targets
//! without `dbus`, `libsecret`, or `openssl` C dependencies:
//! - Windows: direct Win32 `advapi32.dll` (`CredReadW`/`CredWriteW`/`CredDeleteW`)
//!   matching Python `keyring.backends.Windows.WinVaultKeyring` layout
//!   (`TargetName = "paperforge"` and `"{username}@paperforge"`, UTF-16LE blob).
//! - macOS: direct `Security.framework` Generic Password APIs (`service`, `account`).
//! - Linux: `secret-tool` CLI (secret passed strictly via stdin, never argv).
//! - Tests: `PAPERFORGE_TEST_KEYRING_FILE` env var overrides the OS backend with
//!   an isolated JSON file (`0600` on Unix) so unit tests never touch host stores.

use crate::config_ops::{pf_err, pf_ok};
use crate::platform::atomic_write_bytes;
use serde_json::{json, Map, Value};
use std::env;
use std::fs;
use std::path::{Path, PathBuf};

pub const KEYRING_SERVICE: &str = "paperforge";
pub const DEFAULT_PROFILE: &str = "default";
pub const VALID_KINDS: &[&str] = &["ocr", "embedding", "easyscholar", "trans"];
pub const TEST_KEYRING_FILE_ENV: &str = "PAPERFORGE_TEST_KEYRING_FILE";

#[derive(Debug, Clone)]
pub struct CredentialError {
    pub code: &'static str,
    pub message: String,
}

impl CredentialError {
    fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }

    fn error_code(&self) -> &'static str {
        match self.code {
            "credential.missing" => "CREDENTIAL_MISSING",
            "credential.backend_unavailable" => "CREDENTIAL_BACKEND_UNAVAILABLE",
            "credential.backend_locked" => "CREDENTIAL_BACKEND_LOCKED",
            "credential.permission_denied" => "CREDENTIAL_PERMISSION_DENIED",
            "credential.backend_error" => "CREDENTIAL_BACKEND_ERROR",
            "credential.input_required" => "CREDENTIAL_INPUT_REQUIRED",
            "credential.conflict" => "CREDENTIAL_CONFLICT",
            "credential.invalid_profile" => "CREDENTIAL_INVALID_PROFILE",
            "credential.confirm_required" => "CREDENTIAL_CONFIRM_REQUIRED",
            _ => "INTERNAL_ERROR",
        }
    }

    fn state_str(&self) -> &'static str {
        match self.code {
            "credential.backend_unavailable" => "backend_unavailable",
            "credential.backend_locked" => "backend_locked",
            "credential.permission_denied" => "permission_denied",
            _ => "backend_error",
        }
    }

    fn remediation_code(&self) -> Option<&'static str> {
        match self.code {
            "credential.missing" => Some("credential.set_required"),
            "credential.backend_unavailable" => Some("credential.backend_unavailable_remediation"),
            "credential.backend_locked" => Some("credential.backend_locked_remediation"),
            "credential.permission_denied" => Some("credential.permission_denied_remediation"),
            "credential.backend_error" => Some("credential.backend_error_remediation"),
            _ => None,
        }
    }
}

pub fn validate_kind(kind: &str) -> bool {
    VALID_KINDS.contains(&kind)
}

pub fn validate_profile(profile: &str) -> bool {
    let bytes = profile.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 64
        && bytes[0].is_ascii_lowercase()
        && bytes
            .iter()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'_')
}

pub fn env_var_name(kind: &str, profile: &str) -> String {
    format!(
        "PAPERFORGE_CREDENTIAL_{}__{}",
        kind.to_ascii_uppercase(),
        profile.to_ascii_uppercase()
    )
}

pub fn keyring_username(kind: &str, profile: &str) -> String {
    format!("{kind}:{profile}")
}

fn canonical_env_value(kind: &str, profile: &str) -> Option<String> {
    let name = env_var_name(kind, profile);
    env::var(name)
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

fn test_keyring_file_path() -> Option<PathBuf> {
    if let Some(p) = env::var(TEST_KEYRING_FILE_ENV)
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
    {
        return Some(p);
    }
    #[cfg(test)]
    {
        Some(env::temp_dir().join(format!(
            "paperforge-default-test-keyring-{}.json",
            std::process::id()
        )))
    }
    #[cfg(not(test))]
    {
        None
    }
}

fn backend_name() -> &'static str {
    if test_keyring_file_path().is_some() {
        return "test_file_keyring";
    }
    #[cfg(target_os = "windows")]
    {
        "windows_credential_manager"
    }
    #[cfg(target_os = "macos")]
    {
        "macos_keychain"
    }
    #[cfg(target_os = "linux")]
    {
        "linux_secret_service"
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
    {
        "unavailable"
    }
}

// ── Test file backend (isolated JSON map, 0600 on Unix) ────────────────────

fn test_key(service: &str, username: &str) -> String {
    format!("{service}:{username}")
}

fn read_test_store(path: &Path) -> Result<Map<String, Value>, CredentialError> {
    if !path.exists() {
        return Ok(Map::new());
    }
    let bytes = fs::read(path)
        .map_err(|e| CredentialError::new("credential.backend_error", format!("test keyring read failed: {e}")))?;
    if bytes.iter().all(|b| b.is_ascii_whitespace()) {
        return Ok(Map::new());
    }
    let val: Value = serde_json::from_slice(&bytes)
        .map_err(|e| CredentialError::new("credential.backend_error", format!("test keyring corrupt: {e}")))?;
    val.as_object()
        .cloned()
        .ok_or_else(|| CredentialError::new("credential.backend_error", "test keyring must be a JSON object"))
}

fn write_test_store(path: &Path, map: &Map<String, Value>) -> Result<(), CredentialError> {
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent).map_err(|e| {
                CredentialError::new("credential.backend_error", format!("test keyring mkdir failed: {e}"))
            })?;
        }
    }
    let mut bytes = serde_json::to_vec_pretty(&Value::Object(map.clone()))
        .map_err(|e| CredentialError::new("credential.backend_error", format!("test keyring serialize failed: {e}")))?;
    bytes.push(b'\n');
    atomic_write_bytes(path, &bytes)
        .map_err(|e| CredentialError::new("credential.backend_error", format!("test keyring write failed: {e}")))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
    }
    Ok(())
}

// ── Windows Credential Manager backend (Python WinVaultKeyring parity) ─────

#[cfg(target_os = "windows")]
mod os_keyring {
    use super::CredentialError;
    use std::ffi::c_void;
    use std::os::windows::ffi::OsStrExt;
    use std::ptr;

    const CRED_TYPE_GENERIC: u32 = 1;
    const CRED_PERSIST_ENTERPRISE: u32 = 3;
    const ERROR_NOT_FOUND: u32 = 1168;
    const ERROR_ACCESS_DENIED: u32 = 5;

    #[repr(C)]
    struct FileTime {
        dw_low_date_time: u32,
        dw_high_date_time: u32,
    }

    #[repr(C)]
    struct CredentialW {
        flags: u32,
        cred_type: u32,
        target_name: *mut u16,
        comment: *mut u16,
        last_written: FileTime,
        credential_blob_size: u32,
        credential_blob: *mut u8,
        persist: u32,
        attribute_count: u32,
        attributes: *mut c_void,
        target_alias: *mut u16,
        user_name: *mut u16,
    }

    #[link(name = "advapi32")]
    extern "system" {
        fn CredReadW(
            target_name: *const u16,
            cred_type: u32,
            flags: u32,
            credential: *mut *mut CredentialW,
        ) -> i32;
        fn CredWriteW(credential: *const CredentialW, flags: u32) -> i32;
        fn CredDeleteW(target_name: *const u16, cred_type: u32, flags: u32) -> i32;
        fn CredFree(buffer: *mut c_void);
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn GetLastError() -> u32;
    }

    fn to_wide(s: &str) -> Vec<u16> {
        std::ffi::OsStr::new(s)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect()
    }

    unsafe fn from_wide_ptr(ptr: *const u16) -> String {
        if ptr.is_null() {
            return String::new();
        }
        let mut len = 0usize;
        while *ptr.add(len) != 0 {
            len += 1;
        }
        let slice = std::slice::from_raw_parts(ptr, len);
        String::from_utf16_lossy(slice)
    }

    fn decode_blob(bytes: &[u8]) -> String {
        if bytes.is_empty() {
            return String::new();
        }
        if bytes.len() % 2 == 0 {
            let units: Vec<u16> = bytes
                .chunks_exact(2)
                .map(|c| u16::from_le_bytes([c[0], c[1]]))
                .collect();
            if let Ok(decoded) = String::from_utf16(&units) {
                return decoded.strip_prefix('\u{feff}').unwrap_or(&decoded).to_string();
            }
        }
        String::from_utf8_lossy(bytes).into_owned()
    }

    fn map_win_err(code: u32, op: &str) -> CredentialError {
        if code == ERROR_ACCESS_DENIED {
            return CredentialError::new(
                "credential.permission_denied",
                format!("Windows Credential Manager access denied ({op})"),
            );
        }
        CredentialError::new(
            "credential.backend_error",
            format!("Windows Credential Manager {op} failed (winerror={code})"),
        )
    }

    struct RawCred {
        user_name: String,
        secret: String,
    }

    fn read_target(target: &str) -> Result<Option<RawCred>, CredentialError> {
        let wide_target = to_wide(target);
        let mut cred_ptr: *mut CredentialW = ptr::null_mut();
        let ok = unsafe { CredReadW(wide_target.as_ptr(), CRED_TYPE_GENERIC, 0, &mut cred_ptr) };
        if ok == 0 {
            let err = unsafe { GetLastError() };
            if err == ERROR_NOT_FOUND {
                return Ok(None);
            }
            return Err(map_win_err(err, "read"));
        }
        let result = unsafe {
            let cred = &*cred_ptr;
            let user_name = from_wide_ptr(cred.user_name);
            let blob = if cred.credential_blob.is_null() || cred.credential_blob_size == 0 {
                &[]
            } else {
                std::slice::from_raw_parts(cred.credential_blob, cred.credential_blob_size as usize)
            };
            let secret = decode_blob(blob);
            CredFree(cred_ptr as *mut c_void);
            RawCred { user_name, secret }
        };
        Ok(Some(result))
    }

    fn write_target(target: &str, username: &str, secret: &str) -> Result<(), CredentialError> {
        let mut wide_target = to_wide(target);
        let mut wide_user = to_wide(username);
        let mut wide_comment = to_wide("Stored using python-keyring");
        let mut blob: Vec<u8> = secret.encode_utf16().flat_map(|u| u.to_le_bytes()).collect();
        let cred = CredentialW {
            flags: 0,
            cred_type: CRED_TYPE_GENERIC,
            target_name: wide_target.as_mut_ptr(),
            comment: wide_comment.as_mut_ptr(),
            last_written: FileTime {
                dw_low_date_time: 0,
                dw_high_date_time: 0,
            },
            credential_blob_size: blob.len() as u32,
            credential_blob: if blob.is_empty() {
                ptr::null_mut()
            } else {
                blob.as_mut_ptr()
            },
            persist: CRED_PERSIST_ENTERPRISE,
            attribute_count: 0,
            attributes: ptr::null_mut(),
            target_alias: ptr::null_mut(),
            user_name: wide_user.as_mut_ptr(),
        };
        let ok = unsafe { CredWriteW(&cred, 0) };
        if ok == 0 {
            let err = unsafe { GetLastError() };
            return Err(map_win_err(err, "write"));
        }
        Ok(())
    }

    fn delete_target(target: &str) -> Result<bool, CredentialError> {
        let wide_target = to_wide(target);
        let ok = unsafe { CredDeleteW(wide_target.as_ptr(), CRED_TYPE_GENERIC, 0) };
        if ok == 0 {
            let err = unsafe { GetLastError() };
            if err == ERROR_NOT_FOUND {
                return Ok(false);
            }
            return Err(map_win_err(err, "delete"));
        }
        Ok(true)
    }

    fn compound_name(username: &str, service: &str) -> String {
        format!("{username}@{service}")
    }

    pub fn get_password(service: &str, username: &str) -> Result<Option<String>, CredentialError> {
        let compound = compound_name(username, service);
        if let Some(c) = read_target(&compound)? {
            if c.user_name == username {
                return Ok(Some(c.secret));
            }
        }
        if let Some(c) = read_target(service)? {
            if c.user_name == username {
                return Ok(Some(c.secret));
            }
        }
        Ok(None)
    }

    pub fn set_password(service: &str, username: &str, secret: &str) -> Result<(), CredentialError> {
        // Store each `<kind>:<profile>` under its own dedicated compound target
        // (`<username>@paperforge`) so writing one API key NEVER moves or touches
        // another service's key in Windows Credential Manager.
        let compound = compound_name(username, service);
        write_target(&compound, username, secret)?;
        if let Some(dup) = read_target(service)? {
            if dup.user_name == username {
                let _ = delete_target(service);
            }
        }
        Ok(())
    }

    pub fn delete_password(service: &str, username: &str) -> Result<bool, CredentialError> {
        let mut deleted = false;
        let compound = compound_name(username, service);
        for target in [service, compound.as_str()] {
            if let Some(existing) = read_target(target)? {
                if existing.user_name == username {
                    if delete_target(target)? {
                        deleted = true;
                    }
                }
            }
        }
        Ok(deleted)
    }
}

// ── macOS Security.framework Keychain backend ──────────────────────────────

#[cfg(target_os = "macos")]
mod os_keyring {
    use super::CredentialError;
    use std::ffi::c_void;
    use std::ptr;

    const ERR_SEC_SUCCESS: i32 = 0;
    const ERR_SEC_ITEM_NOT_FOUND: i32 = -25300;
    const ERR_SEC_AUTH_FAILED: i32 = -25293;
    const ERR_SEC_INTERACTION_NOT_ALLOWED: i32 = -25308;

    #[link(name = "Security", kind = "framework")]
    extern "C" {
        fn SecKeychainFindGenericPassword(
            keychain_or_array: *const c_void,
            service_name_length: u32,
            service_name: *const u8,
            account_name_length: u32,
            account_name: *const u8,
            password_length: *mut u32,
            password_data: *mut *mut c_void,
            item_ref: *mut *mut c_void,
        ) -> i32;
        fn SecKeychainAddGenericPassword(
            keychain: *const c_void,
            service_name_length: u32,
            service_name: *const u8,
            account_name_length: u32,
            account_name: *const u8,
            password_length: u32,
            password_data: *const u8,
            item_ref: *mut *mut c_void,
        ) -> i32;
        fn SecKeychainItemModifyContent(
            item_ref: *mut c_void,
            attr_list: *const c_void,
            length: u32,
            data: *const u8,
        ) -> i32;
        fn SecKeychainItemDelete(item_ref: *mut c_void) -> i32;
        fn SecKeychainItemFreeContent(attr_list: *mut c_void, data: *mut c_void) -> i32;
    }

    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        fn CFRelease(cf: *mut c_void);
    }

    fn map_osstatus(status: i32, op: &str) -> CredentialError {
        if status == ERR_SEC_INTERACTION_NOT_ALLOWED {
            return CredentialError::new(
                "credential.backend_locked",
                format!("macOS Keychain is locked ({op})"),
            );
        }
        if status == ERR_SEC_AUTH_FAILED {
            return CredentialError::new(
                "credential.permission_denied",
                format!("macOS Keychain access denied ({op})"),
            );
        }
        CredentialError::new(
            "credential.backend_error",
            format!("macOS Keychain {op} failed (OSStatus={status})"),
        )
    }

    pub fn get_password(service: &str, username: &str) -> Result<Option<String>, CredentialError> {
        let mut pw_len: u32 = 0;
        let mut pw_data: *mut c_void = ptr::null_mut();
        let status = unsafe {
            SecKeychainFindGenericPassword(
                ptr::null(),
                service.len() as u32,
                service.as_ptr(),
                username.len() as u32,
                username.as_ptr(),
                &mut pw_len,
                &mut pw_data,
                ptr::null_mut(),
            )
        };
        if status == ERR_SEC_ITEM_NOT_FOUND {
            return Ok(None);
        }
        if status != ERR_SEC_SUCCESS {
            return Err(map_osstatus(status, "read"));
        }
        let secret = unsafe {
            let bytes = if pw_data.is_null() || pw_len == 0 {
                &[]
            } else {
                std::slice::from_raw_parts(pw_data as *const u8, pw_len as usize)
            };
            let s = String::from_utf8_lossy(bytes).into_owned();
            SecKeychainItemFreeContent(ptr::null_mut(), pw_data);
            s
        };
        Ok(Some(secret))
    }

    pub fn set_password(service: &str, username: &str, secret: &str) -> Result<(), CredentialError> {
        let mut item_ref: *mut c_void = ptr::null_mut();
        let status = unsafe {
            SecKeychainFindGenericPassword(
                ptr::null(),
                service.len() as u32,
                service.as_ptr(),
                username.len() as u32,
                username.as_ptr(),
                ptr::null_mut(),
                ptr::null_mut(),
                &mut item_ref,
            )
        };
        if status == ERR_SEC_SUCCESS && !item_ref.is_null() {
            let mod_status = unsafe {
                let s = SecKeychainItemModifyContent(
                    item_ref,
                    ptr::null(),
                    secret.len() as u32,
                    secret.as_ptr(),
                );
                CFRelease(item_ref);
                s
            };
            if mod_status != ERR_SEC_SUCCESS {
                return Err(map_osstatus(mod_status, "write"));
            }
            return Ok(());
        }
        if !item_ref.is_null() {
            unsafe { CFRelease(item_ref) };
        }
        if status != ERR_SEC_ITEM_NOT_FOUND {
            return Err(map_osstatus(status, "read"));
        }
        let add_status = unsafe {
            SecKeychainAddGenericPassword(
                ptr::null(),
                service.len() as u32,
                service.as_ptr(),
                username.len() as u32,
                username.as_ptr(),
                secret.len() as u32,
                secret.as_ptr(),
                ptr::null_mut(),
            )
        };
        if add_status != ERR_SEC_SUCCESS {
            return Err(map_osstatus(add_status, "write"));
        }
        Ok(())
    }

    pub fn delete_password(service: &str, username: &str) -> Result<bool, CredentialError> {
        let mut item_ref: *mut c_void = ptr::null_mut();
        let status = unsafe {
            SecKeychainFindGenericPassword(
                ptr::null(),
                service.len() as u32,
                service.as_ptr(),
                username.len() as u32,
                username.as_ptr(),
                ptr::null_mut(),
                ptr::null_mut(),
                &mut item_ref,
            )
        };
        if status == ERR_SEC_ITEM_NOT_FOUND {
            return Ok(false);
        }
        if status != ERR_SEC_SUCCESS {
            return Err(map_osstatus(status, "read"));
        }
        let del_status = unsafe {
            let s = SecKeychainItemDelete(item_ref);
            CFRelease(item_ref);
            s
        };
        if del_status != ERR_SEC_SUCCESS {
            return Err(map_osstatus(del_status, "delete"));
        }
        Ok(true)
    }
}

// ── Linux SecretService backend via `secret-tool` (zero musl C deps) ───────

#[cfg(target_os = "linux")]
mod os_keyring {
    use super::CredentialError;
    use std::io::{ErrorKind, Read, Write};
    use std::process::{Command, Stdio};
    use std::thread;
    use std::time::{Duration, Instant};

    const SECRET_TOOL_TIMEOUT: Duration = Duration::from_secs(5);

    fn map_stderr(stderr: &str, op: &str) -> CredentialError {
        let lower = stderr.to_ascii_lowercase();
        if lower.contains("cannot autolaunch d-bus")
            || lower.contains("failed to connect to")
            || lower.contains("org.freedesktop.secrets")
            || lower.contains("no such file or directory")
        {
            return CredentialError::new(
                "credential.backend_unavailable",
                format!("no secure keyring backend ({op})"),
            );
        }
        if lower.contains("locked") || lower.contains("unlock") {
            return CredentialError::new(
                "credential.backend_locked",
                format!("keyring is locked ({op})"),
            );
        }
        if lower.contains("permission") || lower.contains("denied") {
            return CredentialError::new(
                "credential.permission_denied",
                format!("keyring access denied ({op})"),
            );
        }
        CredentialError::new(
            "credential.backend_error",
            format!("keyring {op} failed: {}", stderr.trim()),
        )
    }

    pub(crate) fn run_cmd_with_timeout(
        program: &str,
        args: &[&str],
        stdin_bytes: Option<&[u8]>,
        timeout: Duration,
        op: &str,
    ) -> Result<(bool, Vec<u8>, Vec<u8>), CredentialError> {
        let mut child = Command::new(program)
            .args(args)
            .stdin(if stdin_bytes.is_some() {
                Stdio::piped()
            } else {
                Stdio::null()
            })
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| {
                if e.kind() == ErrorKind::NotFound {
                    CredentialError::new(
                        "credential.backend_unavailable",
                        "no secure keyring backend (secret-tool not installed)",
                    )
                } else {
                    CredentialError::new(
                        "credential.backend_error",
                        format!("keyring {op} failed: {e}"),
                    )
                }
            })?;

        if let Some(bytes) = stdin_bytes {
            if let Some(mut stdin) = child.stdin.take() {
                if let Err(e) = stdin.write_all(bytes) {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(CredentialError::new(
                        "credential.backend_error",
                        format!("keyring stdin write failed: {e}"),
                    ));
                }
            }
        }

        let stdout_pipe = child.stdout.take();
        let stderr_pipe = child.stderr.take();
        let stdout_handle = thread::spawn(move || {
            let mut buf = Vec::new();
            if let Some(mut r) = stdout_pipe {
                let _ = r.read_to_end(&mut buf);
            }
            buf
        });
        let stderr_handle = thread::spawn(move || {
            let mut buf = Vec::new();
            if let Some(mut r) = stderr_pipe {
                let _ = r.read_to_end(&mut buf);
            }
            buf
        });

        let deadline = Instant::now() + timeout;
        let status = loop {
            match child.try_wait() {
                Ok(Some(st)) => break st,
                Ok(None) => {
                    if Instant::now() >= deadline {
                        let _ = child.kill();
                        let _ = child.wait();
                        drop(stdout_handle);
                        drop(stderr_handle);
                        return Err(CredentialError::new(
                            "credential.backend_locked",
                            format!(
                                "keyring {op} timed out after {}s (D-Bus or keyring may be locked)",
                                timeout.as_secs()
                            ),
                        ));
                    }
                    thread::sleep(Duration::from_millis(25));
                }
                Err(e) => {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(CredentialError::new(
                        "credential.backend_error",
                        format!("keyring {op} failed: {e}"),
                    ));
                }
            }
        };

        let stdout = stdout_handle.join().unwrap_or_default();
        let stderr = stderr_handle.join().unwrap_or_default();
        Ok((status.success(), stdout, stderr))
    }

    pub fn get_password(service: &str, username: &str) -> Result<Option<String>, CredentialError> {
        let (ok, stdout, stderr) = run_cmd_with_timeout(
            "secret-tool",
            &["lookup", "service", service, "username", username],
            None,
            SECRET_TOOL_TIMEOUT,
            "read",
        )?;
        if ok {
            let val = String::from_utf8_lossy(&stdout)
                .trim_end_matches(&['\r', '\n'][..])
                .to_string();
            return Ok(if val.is_empty() { None } else { Some(val) });
        }
        let stderr_str = String::from_utf8_lossy(&stderr);
        if stderr_str.trim().is_empty() {
            return Ok(None);
        }
        Err(map_stderr(&stderr_str, "read"))
    }

    pub fn set_password(service: &str, username: &str, secret: &str) -> Result<(), CredentialError> {
        let label = format!("paperforge:{username}");
        let (ok, _stdout, stderr) = run_cmd_with_timeout(
            "secret-tool",
            &["store", "--label", &label, "service", service, "username", username],
            Some(secret.as_bytes()),
            SECRET_TOOL_TIMEOUT,
            "write",
        )?;
        if !ok {
            return Err(map_stderr(&String::from_utf8_lossy(&stderr), "write"));
        }
        Ok(())
    }

    pub fn delete_password(service: &str, username: &str) -> Result<bool, CredentialError> {
        let existed = get_password(service, username)?.is_some();
        if !existed {
            return Ok(false);
        }
        let (ok, _stdout, stderr) = run_cmd_with_timeout(
            "secret-tool",
            &["clear", "service", service, "username", username],
            None,
            SECRET_TOOL_TIMEOUT,
            "delete",
        )?;
        if !ok {
            let stderr_str = String::from_utf8_lossy(&stderr);
            if !stderr_str.trim().is_empty() {
                return Err(map_stderr(&stderr_str, "delete"));
            }
        }
        Ok(true)
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn secret_tool_timeout_kills_and_reaps_hanging_child() {
            let start = Instant::now();
            let err = run_cmd_with_timeout(
                "sh",
                &["-c", "sleep 30"],
                None,
                Duration::from_millis(150),
                "read",
            )
            .expect_err("hanging command must time out");
            assert_eq!(err.code, "credential.backend_locked");
            assert!(
                start.elapsed() < Duration::from_secs(3),
                "timeout took too long: {:?}",
                start.elapsed()
            );
        }
    }
}

#[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
mod os_keyring {
    use super::CredentialError;

    pub fn get_password(_service: &str, _username: &str) -> Result<Option<String>, CredentialError> {
        Err(CredentialError::new(
            "credential.backend_unavailable",
            "no secure keyring backend on this platform",
        ))
    }

    pub fn set_password(_service: &str, _username: &str, _secret: &str) -> Result<(), CredentialError> {
        Err(CredentialError::new(
            "credential.backend_unavailable",
            "no secure keyring backend on this platform",
        ))
    }

    pub fn delete_password(_service: &str, _username: &str) -> Result<bool, CredentialError> {
        Err(CredentialError::new(
            "credential.backend_unavailable",
            "no secure keyring backend on this platform",
        ))
    }
}

// ── Backend dispatch (test file override -> OS keyring) ────────────────────

fn kr_get(service: &str, username: &str) -> Result<Option<String>, CredentialError> {
    if let Some(path) = test_keyring_file_path() {
        let map = read_test_store(&path)?;
        return Ok(map
            .get(&test_key(service, username))
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .map(String::from));
    }
    os_keyring::get_password(service, username)
}

fn kr_set(service: &str, username: &str, secret: &str) -> Result<(), CredentialError> {
    if let Some(path) = test_keyring_file_path() {
        let mut map = read_test_store(&path)?;
        map.insert(test_key(service, username), Value::String(secret.to_string()));
        return write_test_store(&path, &map);
    }
    os_keyring::set_password(service, username, secret)
}

fn kr_delete(service: &str, username: &str) -> Result<bool, CredentialError> {
    if let Some(path) = test_keyring_file_path() {
        let mut map = read_test_store(&path)?;
        let existed = map.remove(&test_key(service, username)).is_some();
        if existed {
            write_test_store(&path, &map)?;
        }
        return Ok(existed);
    }
    os_keyring::delete_password(service, username)
}

fn restore_prior(username: &str, prior: Option<&str>) {
    if let Some(p) = prior {
        if !p.is_empty() {
            let _ = kr_set(KEYRING_SERVICE, username, p);
            return;
        }
    }
    let _ = kr_delete(KEYRING_SERVICE, username);
}

// ── Public API ─────────────────────────────────────────────────────────────

/// Read a credential secret directly (canonical env var -> OS keyring).
/// Returns `None` when missing, invalid, or backend unavailable.
pub fn read_secret(kind: &str, profile: Option<&str>) -> Option<String> {
    if !validate_kind(kind) {
        return None;
    }
    let prof = profile.unwrap_or(DEFAULT_PROFILE);
    if !validate_profile(prof) {
        return None;
    }
    if let Some(v) = canonical_env_value(kind, prof) {
        return Some(v);
    }
    let username = keyring_username(kind, prof);
    kr_get(KEYRING_SERVICE, &username)
        .ok()
        .flatten()
        .filter(|s| !s.is_empty())
}

/// Read a credential secret for `profile`, falling back to `"default"` when
/// `profile` is custom/non-default so keys saved via the default UI slot remain
/// resolvable even if a vault config specifies a named profile.
pub fn read_secret_with_fallback(kind: &str, profile: Option<&str>) -> Option<String> {
    if let Some(p) = profile.map(str::trim).filter(|s| !s.is_empty()) {
        if let Some(v) = read_secret(kind, Some(p)) {
            return Some(v);
        }
        if p != DEFAULT_PROFILE {
            return read_secret(kind, Some(DEFAULT_PROFILE));
        }
        return None;
    }
    read_secret(kind, Some(DEFAULT_PROFILE))
}

/// Build the `auth.status` entry object without ever returning the secret value.
pub fn credential_status_json(kind: &str, profile: Option<&str>) -> Value {
    let prof = profile.unwrap_or(DEFAULT_PROFILE);
    if canonical_env_value(kind, prof).is_some() {
        return json!({
            "kind": kind,
            "profile": prof,
            "state": "available",
            "source": "environment",
            "backend": Value::Null,
            "remediation_code": Value::Null,
        });
    }
    let username = keyring_username(kind, prof);
    let backend = backend_name();
    match kr_get(KEYRING_SERVICE, &username) {
        Ok(Some(v)) if !v.is_empty() => json!({
            "kind": kind,
            "profile": prof,
            "state": "available",
            "source": "keyring",
            "backend": backend,
            "remediation_code": Value::Null,
        }),
        Ok(_) => json!({
            "kind": kind,
            "profile": prof,
            "state": "missing",
            "source": Value::Null,
            "backend": backend,
            "remediation_code": "credential.set_required",
        }),
        Err(err) => json!({
            "kind": kind,
            "profile": prof,
            "state": err.state_str(),
            "source": Value::Null,
            "backend": Value::Null,
            "remediation_code": err.remediation_code(),
        }),
    }
}

fn store_secret(kind: &str, profile: &str, secret: &str, replace: bool) -> Result<(), CredentialError> {
    if secret.is_empty() {
        return Err(CredentialError::new(
            "credential.input_required",
            "empty secret rejected",
        ));
    }
    let username = keyring_username(kind, profile);
    let existing = kr_get(KEYRING_SERVICE, &username)?;
    if let Some(ref ex) = existing {
        if !ex.is_empty() && ex != secret && !replace {
            return Err(CredentialError::new(
                "credential.conflict",
                format!("a different durable value exists for {username} — replace explicitly"),
            ));
        }
    }
    if let Err(err) = kr_set(KEYRING_SERVICE, &username, secret) {
        restore_prior(&username, existing.as_deref());
        return Err(err);
    }
    let verified = match kr_get(KEYRING_SERVICE, &username) {
        Ok(v) => v,
        Err(err) => {
            restore_prior(&username, existing.as_deref());
            return Err(err);
        }
    };
    if verified.as_deref() != Some(secret) {
        restore_prior(&username, existing.as_deref());
        return Err(CredentialError::new(
            "credential.backend_error",
            format!("keyring write verification failed for {username}"),
        ));
    }
    Ok(())
}

fn err_resp(command: &str, err: &CredentialError) -> (i32, String, String) {
    let out = pf_err(command, err.error_code(), &err.message, json!({}), &[]);
    (1, format!("{out}\n"), String::new())
}

fn parse_profile_flag(argv: &[String]) -> Option<String> {
    let mut i = 0;
    while i < argv.len() {
        if argv[i] == "--profile" {
            return argv.get(i + 1).cloned();
        }
        if let Some(rest) = argv[i].strip_prefix("--profile=") {
            return Some(rest.to_string());
        }
        i += 1;
    }
    None
}

fn positional_args(argv: &[String]) -> Vec<&str> {
    let mut out = Vec::new();
    let mut i = 0;
    while i < argv.len() {
        let a = &argv[i];
        if a == "--profile" {
            i += 2;
            continue;
        }
        if a.starts_with('-') {
            i += 1;
            continue;
        }
        out.push(a.as_str());
        i += 1;
    }
    out
}

/// Handle `auth status|set|delete ... --json` natively.
/// Returns `Some((exit_code, stdout, stderr))` when handled, or `None` to delegate
/// (`auth migrate` or non-`--json` invocations).
pub fn try_handle_auth_cli(
    _vault: &Path,
    argv: &[String],
    stdin_text: Option<&str>,
) -> Option<(i32, String, String)> {
    let is_json = argv.iter().any(|a| a == "--json");
    if argv.first().map(|s| s.as_str()) != Some("auth") || !is_json {
        return None;
    }

    let pos = positional_args(&argv[1..]);
    let verb = *pos.first()?;
    let profile_owned = parse_profile_flag(&argv[1..]).unwrap_or_else(|| DEFAULT_PROFILE.to_string());
    let profile = profile_owned.as_str();

    match verb {
        "status" => {
            let credentials = if let Some(&kind) = pos.get(1) {
                if !validate_kind(kind) {
                    let out = pf_err(
                        "auth.status",
                        "VALIDATION_ERROR",
                        &format!("invalid credential kind: {kind}"),
                        json!({"kind": kind}),
                        &[],
                    );
                    return Some((2, format!("{out}\n"), String::new()));
                }
                if !validate_profile(profile) {
                    let err = CredentialError::new(
                        "credential.invalid_profile",
                        format!("invalid credential profile: {profile}"),
                    );
                    return Some(err_resp("auth.status", &err));
                }
                vec![credential_status_json(kind, Some(profile))]
            } else {
                vec![
                    credential_status_json("ocr", Some(DEFAULT_PROFILE)),
                    credential_status_json("embedding", Some(DEFAULT_PROFILE)),
                    credential_status_json("easyscholar", Some(DEFAULT_PROFILE)),
                    credential_status_json("trans", Some(DEFAULT_PROFILE)),
                ]
            };
            let out = pf_ok(
                "auth.status",
                json!({
                    "schema_version": 1,
                    "credentials": credentials,
                }),
            );
            Some((0, format!("{out}\n"), String::new()))
        }
        "set" => {
            let Some(&kind) = pos.get(1) else {
                let out = pf_err("auth.set", "VALIDATION_ERROR", "credential kind required", json!({}), &[]);
                return Some((2, format!("{out}\n"), String::new()));
            };
            if !validate_kind(kind) {
                let out = pf_err(
                    "auth.set",
                    "VALIDATION_ERROR",
                    &format!("invalid credential kind: {kind}"),
                    json!({"kind": kind}),
                    &[],
                );
                return Some((2, format!("{out}\n"), String::new()));
            }
            if !validate_profile(profile) {
                let err = CredentialError::new(
                    "credential.invalid_profile",
                    format!("invalid credential profile: {profile}"),
                );
                return Some(err_resp("auth.set", &err));
            }
            let use_stdin = argv[1..].iter().any(|a| a == "--stdin");
            if !use_stdin {
                let err = CredentialError::new(
                    "credential.input_required",
                    "auth set requires --stdin in non-interactive mode (secrets are never accepted in argv)",
                );
                return Some(err_resp("auth.set", &err));
            }
            let mut secret = stdin_text.unwrap_or("").to_string();
            if secret.ends_with('\n') {
                secret.pop();
            }
            if secret.ends_with('\r') {
                secret.pop();
            }
            if secret.is_empty() {
                let err = CredentialError::new("credential.input_required", "empty secret rejected");
                return Some(err_resp("auth.set", &err));
            }
            let replace = argv[1..].iter().any(|a| a == "--replace");
            if let Err(err) = store_secret(kind, profile, &secret, replace) {
                return Some(err_resp("auth.set", &err));
            }
            let st = credential_status_json(kind, Some(profile));
            let out = pf_ok(
                "auth.set",
                json!({
                    "schema_version": 1,
                    "kind": kind,
                    "profile": profile,
                    "state": st["state"],
                    "source": st["source"],
                }),
            );
            Some((0, format!("{out}\n"), String::new()))
        }
        "delete" => {
            let Some(&kind) = pos.get(1) else {
                let out = pf_err("auth.delete", "VALIDATION_ERROR", "credential kind required", json!({}), &[]);
                return Some((2, format!("{out}\n"), String::new()));
            };
            if !validate_kind(kind) {
                let out = pf_err(
                    "auth.delete",
                    "VALIDATION_ERROR",
                    &format!("invalid credential kind: {kind}"),
                    json!({"kind": kind}),
                    &[],
                );
                return Some((2, format!("{out}\n"), String::new()));
            }
            if !validate_profile(profile) {
                let err = CredentialError::new(
                    "credential.invalid_profile",
                    format!("invalid credential profile: {profile}"),
                );
                return Some(err_resp("auth.delete", &err));
            }
            if !argv[1..].iter().any(|a| a == "--yes") {
                let out = pf_err(
                    "auth.delete",
                    "CREDENTIAL_CONFIRM_REQUIRED",
                    "confirm with --yes",
                    json!({}),
                    &[],
                );
                return Some((2, format!("{out}\n"), String::new()));
            }
            let env_override = canonical_env_value(kind, profile).is_some();
            let username = keyring_username(kind, profile);
            let deleted = match kr_delete(KEYRING_SERVICE, &username) {
                Ok(d) => d,
                Err(err) => return Some(err_resp("auth.delete", &err)),
            };
            let mut warnings = Vec::new();
            if env_override {
                warnings.push(format!(
                    "{} is still set in the environment — resolution remains environment-backed; unset it to fully remove the credential",
                    env_var_name(kind, profile)
                ));
            }
            let mut out = pf_ok(
                "auth.delete",
                json!({
                    "schema_version": 1,
                    "kind": kind,
                    "profile": profile,
                    "deleted": deleted,
                    "environment_override_present": env_override,
                }),
            );
            if !warnings.is_empty() {
                if let Some(m) = out.as_object_mut() {
                    m.insert("warnings".into(), json!(warnings));
                }
            }
            Some((0, format!("{out}\n"), String::new()))
        }
        _ => None, // `auth migrate` delegates to Python if available
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    static ENV_LOCK: Mutex<()> = Mutex::new(());

    fn with_test_keyring<F: FnOnce(&Path)>(name: &str, f: F) {
        let _guard = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let dir = env::temp_dir().join(format!("pf-auth-test-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let kr_file = dir.join("keyring.json");
        env::set_var(TEST_KEYRING_FILE_ENV, &kr_file);
        env::remove_var("PAPERFORGE_CREDENTIAL_OCR__DEFAULT");
        env::remove_var("PAPERFORGE_CREDENTIAL_EMBEDDING__DEFAULT");
        env::remove_var("PAPERFORGE_CREDENTIAL_EASYSCHOLAR__DEFAULT");
        f(&dir);
        env::remove_var(TEST_KEYRING_FILE_ENV);
        env::remove_var("PAPERFORGE_CREDENTIAL_OCR__DEFAULT");
        env::remove_var("PAPERFORGE_CREDENTIAL_EMBEDDING__DEFAULT");
        env::remove_var("PAPERFORGE_CREDENTIAL_EASYSCHOLAR__DEFAULT");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn auth_set_status_conflict_replace_and_delete_roundtrip() {
        with_test_keyring("roundtrip", |vault| {
            // Initially missing
            let (rc, out, _) = try_handle_auth_cli(
                vault,
                &["auth".into(), "status".into(), "ocr".into(), "--json".into()],
                None,
            )
            .unwrap();
            assert_eq!(rc, 0);
            let st: Value = serde_json::from_str(&out).unwrap();
            assert_eq!(st["ok"], true);
            assert_eq!(st["command"], "auth.status");
            assert_eq!(st["data"]["schema_version"], 1);
            assert_eq!(st["data"]["credentials"][0]["kind"], "ocr");
            assert_eq!(st["data"]["credentials"][0]["profile"], "default");
            assert_eq!(st["data"]["credentials"][0]["state"], "missing");
            assert_eq!(
                st["data"]["credentials"][0]["remediation_code"],
                "credential.set_required"
            );

            // Set via stdin (trims trailing CRLF)
            let (rc, out, _) = try_handle_auth_cli(
                vault,
                &["auth".into(), "set".into(), "ocr".into(), "--stdin".into(), "--json".into()],
                Some("tok_alpha_123\r\n"),
            )
            .unwrap();
            assert_eq!(rc, 0, "{out}");
            let set_json: Value = serde_json::from_str(&out).unwrap();
            assert_eq!(set_json["data"]["state"], "available");
            assert_eq!(set_json["data"]["source"], "keyring");
            assert!(!out.contains("tok_alpha_123"), "secret must never be echoed");
            assert_eq!(read_secret("ocr", None).as_deref(), Some("tok_alpha_123"));

            // Conflict without --replace
            let (rc, out, _) = try_handle_auth_cli(
                vault,
                &["auth".into(), "set".into(), "ocr".into(), "--stdin".into(), "--json".into()],
                Some("tok_beta_456\n"),
            )
            .unwrap();
            assert_eq!(rc, 1);
            let conf: Value = serde_json::from_str(&out).unwrap();
            assert_eq!(conf["error"]["code"], "CREDENTIAL_CONFLICT");
            assert_eq!(read_secret("ocr", None).as_deref(), Some("tok_alpha_123"));

            // Replace succeeds
            let (rc, out, _) = try_handle_auth_cli(
                vault,
                &[
                    "auth".into(),
                    "set".into(),
                    "ocr".into(),
                    "--stdin".into(),
                    "--replace".into(),
                    "--json".into(),
                ],
                Some("tok_beta_456\n"),
            )
            .unwrap();
            assert_eq!(rc, 0, "{out}");
            assert_eq!(read_secret("ocr", None).as_deref(), Some("tok_beta_456"));

            // Delete without --yes returns rc=2
            let (rc, out, _) = try_handle_auth_cli(
                vault,
                &["auth".into(), "delete".into(), "ocr".into(), "--json".into()],
                None,
            )
            .unwrap();
            assert_eq!(rc, 2);
            let del_req: Value = serde_json::from_str(&out).unwrap();
            assert_eq!(del_req["error"]["code"], "CREDENTIAL_CONFIRM_REQUIRED");

            // Delete with --yes succeeds
            let (rc, out, _) = try_handle_auth_cli(
                vault,
                &["auth".into(), "delete".into(), "ocr".into(), "--yes".into(), "--json".into()],
                None,
            )
            .unwrap();
            assert_eq!(rc, 0, "{out}");
            let del_ok: Value = serde_json::from_str(&out).unwrap();
            assert_eq!(del_ok["data"]["deleted"], true);
            assert_eq!(read_secret("ocr", None), None);
        });
    }

    #[test]
    fn env_var_overrides_keyring_and_rejects_empty_stdin() {
        with_test_keyring("env_override", |vault| {
            env::set_var("PAPERFORGE_CREDENTIAL_EMBEDDING__DEFAULT", "env_key_xyz");
            assert_eq!(read_secret("embedding", None).as_deref(), Some("env_key_xyz"));
            let st = credential_status_json("embedding", None);
            assert_eq!(st["state"], "available");
            assert_eq!(st["source"], "environment");

            // Default `auth status --json` includes ocr, embedding, easyscholar, and trans
            let (rc_all, out_all, _) = try_handle_auth_cli(
                vault,
                &["auth".into(), "status".into(), "--json".into()],
                None,
            )
            .unwrap();
            assert_eq!(rc_all, 0, "{out_all}");
            let all_json: Value = serde_json::from_str(&out_all).unwrap();
            let kinds: Vec<&str> = all_json["data"]["credentials"]
                .as_array()
                .unwrap()
                .iter()
                .filter_map(|c| c["kind"].as_str())
                .collect();
            assert_eq!(kinds, vec!["ocr", "embedding", "easyscholar", "trans"]);
            assert_eq!(
                read_secret_with_fallback("embedding", Some("custom_profile")).as_deref(),
                Some("env_key_xyz")
            );

            let (rc, out, _) = try_handle_auth_cli(
                vault,
                &[
                    "auth".into(),
                    "set".into(),
                    "ocr".into(),
                    "--stdin".into(),
                    "--json".into(),
                ],
                Some("\r\n"),
            )
            .unwrap();
            assert_eq!(rc, 1);
            let empty_err: Value = serde_json::from_str(&out).unwrap();
            assert_eq!(empty_err["error"]["code"], "CREDENTIAL_INPUT_REQUIRED");
        });
    }
}
