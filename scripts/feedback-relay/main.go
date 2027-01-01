// Command paperforge-feedback-relay is a minimal write-only HTTPS intake relay
// for PaperForge feedback and redacted diagnostic bundles. It verifies a
// write-only X-Feedback-Key, safely unpacks uploaded .zip bundles into a private
// GitHub feedback repository (default: LLLin000/paperforge-feedback), pushes to
// main, and optionally sends a Telegram notification with the submission ID.
package main

import (
	"archive/zip"
	"bytes"
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"
)

const (
	maxUploadBytes     = 25 << 20 // 25 MiB compressed zip
	maxExtractedBytes  = 60 << 20 // 60 MiB uncompressed safety cap
	maxExtractedFiles  = 240
	rateLimitPerHourIP = 30
)

var (
	allowedExt = map[string]bool{
		".md":   true,
		".json": true,
		".png":  true,
		".jpg":  true,
		".webp": true,
		".txt":  true,
		".log":  true,
	}
	unsafeSlugRe = regexp.MustCompile(`[^\p{L}\p{N}._-]+`)
	winDriveRe   = regexp.MustCompile(`^[A-Za-z]:`)
)

type relayConfig struct {
	ListenAddr   string
	UploadKey    string
	RepoDir      string
	RepoSlug     string
	GHUserName   string
	GHUserEmail  string
	GHToken      string
	TelegramBot  string
	TelegramChat string
}

type ipWindow struct {
	mu      sync.Mutex
	buckets map[string][]time.Time
}

func newIPWindow() *ipWindow {
	return &ipWindow{buckets: make(map[string][]time.Time)}
}

func (w *ipWindow) Allow(ip string) bool {
	w.mu.Lock()
	defer w.mu.Unlock()
	now := time.Now()
	cutoff := now.Add(-time.Hour)
	prev := w.buckets[ip]
	kept := prev[:0]
	for _, ts := range prev {
		if ts.After(cutoff) {
			kept = append(kept, ts)
		}
	}
	if len(kept) >= rateLimitPerHourIP {
		w.buckets[ip] = kept
		return false
	}
	w.buckets[ip] = append(kept, now)
	return true
}

type relayServer struct {
	cfg     relayConfig
	gitMu   sync.Mutex
	limiter *ipWindow
}

func main() {
	cfg := relayConfig{
		ListenAddr:   envOr("FEEDBACK_LISTEN_ADDR", "127.0.0.1:38436"),
		UploadKey:    strings.TrimSpace(os.Getenv("FEEDBACK_UPLOAD_KEY")),
		RepoDir:      envOr("FEEDBACK_REPO_DIR", "/srv/paperforge-feedback-repo"),
		RepoSlug:     envOr("FEEDBACK_REPO_SLUG", "LLLin000/paperforge-feedback"),
		GHUserName:   envOr("FEEDBACK_GIT_NAME", "PaperForge Feedback Bot"),
		GHUserEmail:  envOr("FEEDBACK_GIT_EMAIL", "feedback-bot@paperforge.invalid"),
		GHToken:      strings.TrimSpace(os.Getenv("GH_TOKEN")),
		TelegramBot:  strings.TrimSpace(os.Getenv("TELEGRAM_BOT_TOKEN")),
		TelegramChat: strings.TrimSpace(os.Getenv("TELEGRAM_CHAT_ID")),
	}
	if cfg.UploadKey == "" {
		log.Fatal("FEEDBACK_UPLOAD_KEY is required")
	}

	srv := &relayServer{cfg: cfg, limiter: newIPWindow()}
	mux := http.NewServeMux()
	mux.HandleFunc("/healthz", srv.handleHealth)
	mux.HandleFunc("/api/paperforge-feedback/health", srv.handleHealth)
	mux.HandleFunc("/api/paperforge-feedback", srv.handleUpload)

	httpSrv := &http.Server{
		Addr:              cfg.ListenAddr,
		Handler:           withCORS(mux),
		ReadHeaderTimeout: 15 * time.Second,
		ReadTimeout:       60 * time.Second,
		WriteTimeout:      90 * time.Second,
	}
	log.Printf("paperforge-feedback-relay listening on %s -> %s", cfg.ListenAddr, cfg.RepoSlug)
	log.Fatal(httpSrv.ListenAndServe())
}

func withCORS(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Access-Control-Allow-Origin", "*")
		w.Header().Set("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
		w.Header().Set("Access-Control-Allow-Headers", "Content-Type, X-Feedback-Key")
		w.Header().Set("Access-Control-Max-Age", "86400")
		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		next.ServeHTTP(w, r)
	})
}

func (s *relayServer) handleHealth(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"ok": false, "error": "GET required"})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "service": "paperforge-feedback-relay"})
}

func (s *relayServer) handleUpload(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"ok": false, "error": "POST required"})
		return
	}
	key := strings.TrimSpace(r.Header.Get("X-Feedback-Key"))
	if len(key) != len(s.cfg.UploadKey) || subtle.ConstantTimeCompare([]byte(key), []byte(s.cfg.UploadKey)) != 1 {
		writeJSON(w, http.StatusUnauthorized, map[string]any{"ok": false, "error": "invalid feedback key"})
		return
	}
	ip := clientIP(r)
	if !s.limiter.Allow(ip) {
		writeJSON(w, http.StatusTooManyRequests, map[string]any{"ok": false, "error": "rate limit exceeded"})
		return
	}

	r.Body = http.MaxBytesReader(w, r.Body, maxUploadBytes+512*1024)
	if err := r.ParseMultipartForm(maxUploadBytes); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": fmt.Sprintf("parse multipart: %v", err)})
		return
	}
	defer func() {
		if r.MultipartForm != nil {
			_ = r.MultipartForm.RemoveAll()
		}
	}()

	file, _, err := r.FormFile("bundle")
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "missing bundle file"})
		return
	}
	defer file.Close()

	zipBytes, err := io.ReadAll(io.LimitReader(file, maxUploadBytes+1))
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "read bundle failed"})
		return
	}
	if len(zipBytes) == 0 || len(zipBytes) > maxUploadBytes {
		writeJSON(w, http.StatusRequestEntityTooLarge, map[string]any{"ok": false, "error": "bundle empty or exceeds 25MB limit"})
		return
	}

	category := safeSlug(envFallback(r.FormValue("category"), "feedback"), 24)
	versionRaw := safeSlug(envFallback(r.FormValue("version"), "unknown"), 24)
	platformRaw := safeSlug(envFallback(r.FormValue("platform"), "unknown"), 24)
	titleRaw := strings.TrimSpace(r.FormValue("title"))
	summaryRaw := strings.TrimSpace(r.FormValue("summary"))
	includeDiagnostics := strings.EqualFold(strings.TrimSpace(r.FormValue("include_diagnostics")), "true")

	now := time.Now().UTC().In(time.FixedZone("CST", 8*3600))
	shortID := randomShortID(6)
	subID := fmt.Sprintf("PF-%s-%s", now.Format("20060102-150405"), shortID)
	relDir := filepath.ToSlash(filepath.Join("submissions", subID))

	meta := map[string]any{
		"id":                  subID,
		"category":            category,
		"version":             versionRaw,
		"platform":            platformRaw,
		"title":               truncateRunes(titleRaw, 160),
		"include_diagnostics": includeDiagnostics,
		"received_at":         time.Now().UTC().Format(time.RFC3339),
	}

	fileCount, err := s.commitZipToRepo(zipBytes, relDir, subID, category, versionRaw, meta)
	if err != nil {
		log.Printf("commit error [%s]: %v", subID, err)
		writeJSON(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": "store feedback failed"})
		return
	}

	go s.notifyTelegram(subID, category, versionRaw, platformRaw, fileCount, includeDiagnostics, relDir, titleRaw, summaryRaw)
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":         true,
		"id":         subID,
		"repo_path":  relDir,
		"file_count": fileCount,
	})
}

func (s *relayServer) commitZipToRepo(zipBytes []byte, relDir, subID, category, version string, meta map[string]any) (int, error) {
	zr, err := zip.NewReader(bytes.NewReader(zipBytes), int64(len(zipBytes)))
	if err != nil {
		return 0, fmt.Errorf("invalid zip: %w", err)
	}
	if len(zr.File) > maxExtractedFiles {
		return 0, fmt.Errorf("too many files in zip (%d > %d)", len(zr.File), maxExtractedFiles)
	}

	s.gitMu.Lock()
	defer s.gitMu.Unlock()

	if err := s.ensureRepoSynced(); err != nil {
		return 0, err
	}

	destRoot := filepath.Join(s.cfg.RepoDir, filepath.FromSlash(relDir))
	if err := os.MkdirAll(destRoot, 0o755); err != nil {
		return 0, fmt.Errorf("mkdir submission dir: %w", err)
	}

	var totalBytes int64
	written := 0
	for _, zf := range zr.File {
		if zf.FileInfo().IsDir() {
			continue
		}
		if zf.Mode()&os.ModeSymlink != 0 {
			continue
		}
		rawName := strings.ReplaceAll(zf.Name, "\\", "/")
		if strings.Contains(rawName, "\x00") || winDriveRe.MatchString(rawName) || strings.HasPrefix(rawName, "/") {
			return 0, fmt.Errorf("unsafe zip entry path: %s", zf.Name)
		}
		clean := filepath.Clean(rawName)
		if clean == "." || strings.HasPrefix(clean, "..") || filepath.IsAbs(clean) {
			return 0, fmt.Errorf("unsafe zip entry path: %s", zf.Name)
		}
		parts := strings.Split(filepath.ToSlash(clean), "/")
		for _, part := range parts {
			if part == ".." {
				return 0, fmt.Errorf("unsafe zip entry path: %s", zf.Name)
			}
		}
		if len(parts) > 1 && strings.HasPrefix(parts[0], "paperforge-feedback-") {
			clean = filepath.Join(parts[1:]...)
		}
		ext := strings.ToLower(filepath.Ext(clean))
		if !allowedExt[ext] {
			continue
		}
		outPath := filepath.Join(destRoot, clean)
		relCheck, relErr := filepath.Rel(destRoot, outPath)
		if relErr != nil || relCheck == "." || strings.HasPrefix(relCheck, "..") || filepath.IsAbs(relCheck) {
			return 0, fmt.Errorf("zip path escape: %s", zf.Name)
		}
		if err := os.MkdirAll(filepath.Dir(outPath), 0o755); err != nil {
			return 0, err
		}
		rc, err := zf.Open()
		if err != nil {
			return 0, err
		}
		data, readErr := io.ReadAll(io.LimitReader(rc, maxExtractedBytes-totalBytes+1))
		_ = rc.Close()
		if readErr != nil {
			return 0, readErr
		}
		totalBytes += int64(len(data))
		if totalBytes > maxExtractedBytes {
			return 0, errors.New("uncompressed zip exceeds 60MB safety cap")
		}
		if err := os.WriteFile(outPath, data, 0o644); err != nil {
			return 0, err
		}
		written++
	}
	if written == 0 {
		return 0, errors.New("zip contained no allowed feedback files")
	}

	meta["file_count"] = written
	if raw, err := json.MarshalIndent(meta, "", "  "); err == nil {
		_ = os.WriteFile(filepath.Join(destRoot, "submission.json"), raw, 0o644)
	}

	if err := s.runGit("add", relDir); err != nil {
		return written, err
	}
	msg := fmt.Sprintf("feedback(%s): %s (%s, %d files)", subID, category, version, written)
	if err := s.runGit("commit", "-m", msg); err != nil {
		return written, err
	}
	if err := s.runGit("push", "origin", "HEAD:main"); err != nil {
		return written, err
	}
	return written, nil
}

func (s *relayServer) ensureRepoSynced() error {
	if _, err := os.Stat(filepath.Join(s.cfg.RepoDir, ".git")); err != nil {
		if err := os.MkdirAll(filepath.Dir(s.cfg.RepoDir), 0o755); err != nil {
			return err
		}
		cloneURL := s.authenticatedRepoURL()
		cmd := exec.Command("git", "clone", cloneURL, s.cfg.RepoDir)
		if out, err := cmd.CombinedOutput(); err != nil {
			return fmt.Errorf("git clone: %v (%s)", err, s.redact(string(out)))
		}
		_ = s.runGit("config", "user.name", s.cfg.GHUserName)
		_ = s.runGit("config", "user.email", s.cfg.GHUserEmail)
		return nil
	}
	_ = s.runGit("remote", "set-url", "origin", s.authenticatedRepoURL())
	_ = s.runGit("config", "user.name", s.cfg.GHUserName)
	_ = s.runGit("config", "user.email", s.cfg.GHUserEmail)
	if err := s.runGit("pull", "--rebase", "--autostash", "origin", "main"); err != nil {
		return fmt.Errorf("git pull: %w", err)
	}
	return nil
}

func (s *relayServer) authenticatedRepoURL() string {
	if s.cfg.GHToken != "" {
		return fmt.Sprintf("https://x-access-token:%s@github.com/%s.git", s.cfg.GHToken, s.cfg.RepoSlug)
	}
	return fmt.Sprintf("https://github.com/%s.git", s.cfg.RepoSlug)
}

func (s *relayServer) runGit(args ...string) error {
	cmd := exec.Command("git", args...)
	cmd.Dir = s.cfg.RepoDir
	out, err := cmd.CombinedOutput()
	if err != nil {
		return fmt.Errorf("git %s: %v (%s)", strings.Join(args, " "), err, s.redact(string(out)))
	}
	return nil
}

func (s *relayServer) redact(text string) string {
	out := text
	for _, secret := range []string{s.cfg.GHToken, s.cfg.UploadKey, s.cfg.TelegramBot} {
		if secret != "" {
			out = strings.ReplaceAll(out, secret, "<REDACTED>")
		}
	}
	return out
}

func (s *relayServer) notifyTelegram(subID, category, version, platform string, fileCount int, includeDiag bool, relDir, title, summary string) {
	if s.cfg.TelegramBot == "" || s.cfg.TelegramChat == "" {
		return
	}
	diagTag := "否"
	if includeDiag {
		diagTag = "是"
	}
	titleBlock := ""
	if strings.TrimSpace(title) != "" {
		titleBlock = "\n标题：" + truncateRunes(strings.TrimSpace(title), 120)
	}
	summaryBlock := ""
	if strings.TrimSpace(summary) != "" {
		summaryBlock = "\n\n摘要：\n" + truncateRunes(strings.TrimSpace(summary), 360)
	}
	text := fmt.Sprintf("📩 收到 PaperForge 反馈 [%s]\n类型：%s | 版本：%s | 平台：%s\n附带诊断包：%s | 文件：%d 个\n仓库：%s\n目录：%s%s%s",
		subID, category, version, platform, diagTag, fileCount, s.cfg.RepoSlug, relDir, titleBlock, summaryBlock)

	endpoint := fmt.Sprintf("https://api.telegram.org/bot%s/sendMessage", s.cfg.TelegramBot)
	form := url.Values{}
	form.Set("chat_id", s.cfg.TelegramChat)
	form.Set("text", text)
	client := &http.Client{Timeout: 15 * time.Second}
	resp, err := client.PostForm(endpoint, form)
	if err != nil {
		log.Printf("telegram notify failed: %v", s.redact(err.Error()))
		return
	}
	_ = resp.Body.Close()
}

func randomShortID(nBytes int) string {
	buf := make([]byte, nBytes)
	if _, err := rand.Read(buf); err != nil {
		return fmt.Sprintf("%06x", time.Now().UnixNano()&0xffffff)
	}
	return hex.EncodeToString(buf)
}

func safeSlug(s string, maxRunes int) string {
	s = strings.TrimSpace(s)
	s = unsafeSlugRe.ReplaceAllString(s, "-")
	s = strings.Trim(s, "-._")
	if s == "" {
		return "unknown"
	}
	return truncateRunes(s, maxRunes)
}

func truncateRunes(s string, maxRunes int) string {
	rs := []rune(s)
	if len(rs) <= maxRunes {
		return s
	}
	return string(rs[:maxRunes]) + "…"
}

func clientIP(r *http.Request) string {
	if xff := strings.TrimSpace(r.Header.Get("X-Forwarded-For")); xff != "" {
		if idx := strings.IndexByte(xff, ','); idx > 0 {
			return strings.TrimSpace(xff[:idx])
		}
		return xff
	}
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return r.RemoteAddr
	}
	return host
}

func envOr(k, def string) string {
	if v := strings.TrimSpace(os.Getenv(k)); v != "" {
		return v
	}
	return def
}

func envFallback(v, def string) string {
	if t := strings.TrimSpace(v); t != "" {
		return t
	}
	return def
}

func writeJSON(w http.ResponseWriter, code int, body any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(body)
}
