# PaperForge Feedback Relay

Minimal stdlib-only Go relay that accepts PaperForge feedback `.zip` bundles over HTTPS, verifies a write-only `X-Feedback-Key`, safely unpacks allowlisted files into a private GitHub repository (`LLLin000/paperforge-feedback`), and optionally posts a Telegram notification.

## Endpoints

- `GET /healthz` and `GET /api/paperforge-feedback/health` — health probe (`{"ok":true,"service":"paperforge-feedback-relay"}`)
- `POST /api/paperforge-feedback` — multipart upload with field `bundle` (`.zip`, max 25 MiB) and header `X-Feedback-Key`
- `OPTIONS /api/paperforge-feedback` — CORS preflight (`204 No Content`, allowing `app://obsidian.md` requests with `Content-Type, X-Feedback-Key`)

Allowed extracted extensions: `.md`, `.json`, `.png`, `.jpg`, `.webp`, `.txt`, `.log` (max 60 MiB uncompressed, 240 files). Zip slip, symlinks, absolute paths, and Windows drive-letter paths are rejected. Rate limited to 30 requests/hour/IP.

## Environment Variables (`/etc/paperforge-feedback-relay.env`)

```dotenv
FEEDBACK_LISTEN_ADDR=127.0.0.1:38436
FEEDBACK_UPLOAD_KEY=<generate-strong-random-write-only-key>
FEEDBACK_REPO_DIR=/srv/paperforge-feedback-repo
FEEDBACK_REPO_SLUG=LLLin000/paperforge-feedback
FEEDBACK_GIT_NAME=PaperForge Feedback Bot
FEEDBACK_GIT_EMAIL=feedback-bot@paperforge.invalid
GH_TOKEN=<fine-grained-token-with-contents-write-on-feedback-repo-only>
# Optional Telegram notification
TELEGRAM_BOT_TOKEN=<optional-bot-token>
TELEGRAM_CHAT_ID=<optional-chat-id>
```

Keep `/etc/paperforge-feedback-relay.env` mode `0600`. Never commit real keys or tokens.

## Build & Install (VPS)

```bash
go build -o /usr/local/bin/paperforge-feedback-relay .
mkdir -p /srv/paperforge-feedback-repo
cp paperforge-feedback-relay.service /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now paperforge-feedback-relay
```

Put Nginx or Caddy in front of `http://127.0.0.1:38436` with TLS and `client_max_body_size 30m;` (or equivalent).

## Smoke Check

```bash
curl -fsS http://127.0.0.1:38436/healthz
# Expect: {"ok":true,"service":"paperforge-feedback-relay"}

# Unauthorized check (must return 401):
curl -i -X POST http://127.0.0.1:38436/api/paperforge-feedback
```
