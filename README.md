# Cam Board

Cam Board is private, self-hosted whiteboard task management. The API and built React app are served only on `127.0.0.1:8790`; SQLite uses WAL mode at `data/whiteboard.db`.

## Start

```bash
cp .env.example .env # populate only values you need
docker compose up --build -d
curl http://127.0.0.1:8790/api/v1/health
```

On an empty database the server writes a one-time token to `data/setup-token.txt` with mode `0600`. Open the app locally, enter this token, an email, and a 12+ character password. The token is removed after administrator creation; there are no default credentials.

## Demo-mode scanning

Log in, choose **Scan whiteboard now**, and upload an image. It is recorded as `demo`, the original is retained under the data volume, and it moves through preprocessing and reconciliation. Without `VISION_BASE_URL`, `VISION_API_KEY`, and `VISION_MODEL`, it intentionally finishes as `pending_vision`; it never invents extracted tasks. Set those to an OpenAI-compatible multimodal endpoint, then upload again.

`CAM_BOARD_ENCRYPTION_KEY` must be exactly 64 hexadecimal characters before credentials can be stored. It is used solely for AES-256-GCM credential encryption and must be backed up safely. When renaming an existing deployment, change only the variable name and keep its value exactly the same so stored credentials remain decryptable.

## Google Calendar OAuth

Set `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` in `.env` (they take precedence over the legacy write-only Settings fallback), then restart the container. In the Google OAuth client configuration, add this redirect URI exactly:

```
https://cam-board.sterosoniclabs.com/api/v1/google/callback
```

`PUBLIC_BASE_URL` controls that URI and defaults to `https://cam-board.sterosoniclabs.com`. The resolved value is also shown in Settings and `GET /api/v1/google/status`. Sign in and approve consent from Settings; that browser step requires the owner's Google account.

Open, undated tasks are pushed by default as all-day events on their capture date in the configured General timezone. Their summaries use the documented `[Cam Board]` prefix so they remain distinct from explicit calendar events. This can be disabled with **Push undated tasks to Google Calendar** in Settings.

## Eufy and Cloudflare remaining work

Phase A ships the `CameraAdapter`, mock adapter, demo uploader and an honest Eufy placeholder. It does **not** open a camera connection. To enable Eufy, install and inspect the exact supported `eufy-security-client` release, implement only verified APIs in `EufyAdapter`, configure encrypted credentials in Settings, select the actual device, and test wake/short-stream/rate limiting. No Cloudflare tunnel is created; after testing, the owner can create a tunnel that forwards to `http://127.0.0.1:8790` without exposing another port.

## Operations

`scripts/backup.sh` uses SQLite `.backup` rather than copying a WAL database. Stop the service before `scripts/restore.sh`. API documentation is at `/api/v1/docs`, OpenAPI JSON at `/api/v1/openapi.json`.

Development checks: `npm install && npm test && npm run typecheck && npm run build`.
