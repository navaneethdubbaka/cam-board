# Cam Board architecture

Cam Board uses Fastify for versioned `/api/v1` endpoints and to serve Vite's built React client. A single SQLite database uses WAL and foreign keys. The server owns the only persisted scheduler, checking every 30 seconds and scheduling at most one post-restart catch-up. Session cookies are HttpOnly/SameSite=Lax and all cookie mutations require the session CSRF token.

Image uploads are immutable snapshots. The Python worker can crop a calibrated four-point region, correct perspective, apply CLAHE/denoise/sharpening and report blur, glare and darkness. Vision is optional and uses a configurable OpenAI-compatible endpoint. Parsed output is Zod-validated and reconciled transactionally against source mappings, text similarity and deletion tombstones.

Camera adapters are isolated behind a narrow interface. Demo mode is default; `not_configured` is returned unless a real adapter is both implemented and credentialed.
