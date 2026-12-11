# Cam Board API

Cam Board endpoints are under `/api/v1`. Browser requests use an HttpOnly session cookie plus `X-CSRF-Token`; machine callers use a scoped Bearer API token. `GET /health`, `GET /setup/status`, `POST /setup`, `POST /auth/login`, task CRUD, calendar event operations, `POST /scans` (multipart field `image`), scan SSE progress, dashboard, camera status, and ICS export are implemented. Generated OpenAPI is `/api/v1/openapi.json`; interactive docs are `/api/v1/docs`.

Credentials are write-only (`POST /settings/credentials`) and are never returned. There are no shell, arbitrary filesystem, or raw camera credential endpoints.
