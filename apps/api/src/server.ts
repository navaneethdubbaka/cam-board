import Fastify from "fastify";
import cookie from "@fastify/cookie";
import multipart from "@fastify/multipart";
import rateLimit from "@fastify/rate-limit";
import statik from "@fastify/static";
import swagger from "@fastify/swagger";
import swaggerUi from "@fastify/swagger-ui";
import argon2 from "argon2";
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import {
  getDb,
  migrate,
  now,
  id,
  ensureDir,
  normalize,
  similarity,
  encrypt,
  decrypt,
  resolveStoragePaths,
} from "./lib.js";
import { EufyAdapter, type CameraAdapter } from "./camera.js";
import { CaptureLock, decodeCandidates, defaultCaptureSettings, type CaptureSettings } from "./capture.js";
import { Scheduler } from "./scheduler.js";
import { taskCreateSchema } from "@cam-board/shared";
import { parseVisionResult } from "./vision.js";
import { cleanTitle, dayBounds, resolveTemporal } from "./temporal.js";
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dataDir = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : path.resolve(process.cwd(), "data");
const { databasePath, uploadsDir, setupTokenPath } =
  resolveStoragePaths(dataDir);
const preprocessWorker = path.resolve(root, "../../scripts/preprocess.py");
const execFileAsync = promisify(execFile);
const IGNORE_WINDOW_DAYS = 30;
type App = ReturnType<typeof Fastify>;
type GoogleTokens = { access_token: string; refresh_token: string; expiry: string; scope?: string; id_token?: string; account_email?: string | null };
type GoogleFetch = typeof fetch;
// Keep task-created all-day events visually distinct from events made directly
// in Google Calendar or as explicit Cam Board calendar items.
const GOOGLE_UNDATED_TASK_PREFIX = "[Cam Board]";
export function createApp(opts: { db?: any; adapter?: CameraAdapter; reconnectOnBoot?: boolean; googleFetch?: GoogleFetch } = {}) {
  const db = opts.db || getDb(databasePath);
  migrate(db);
  ensureDir(uploadsDir);
  const app = Fastify({ logger: true, trustProxy: false });
  const googleFetch = opts.googleFetch || fetch;
  const publicBaseUrl = (process.env.PUBLIC_BASE_URL || "https://cam-board.sterosoniclabs.com").replace(/\/+$/, "");
  const googleRedirectUri = `${publicBaseUrl}/api/v1/google/callback`;
  // A boot-specific fallback still gives state integrity when credential encryption is not configured.
  const googleStateKey = process.env.CAM_BOARD_ENCRYPTION_KEY
    ? Buffer.from(process.env.CAM_BOARD_ENCRYPTION_KEY, "hex")
    : crypto.randomBytes(32);
  app.log.info({ redirectUri: googleRedirectUri }, "Google Calendar OAuth redirect URI");
  const savedCamera = db.prepare("SELECT device_id FROM camera_connections WHERE id='eufy'").get() as any;
  const adapter = opts.adapter || new EufyAdapter(dataDir, savedCamera?.device_id || undefined);
  const captureLock = new CaptureLock();
  app.register(cookie);
  app.register(multipart, { limits: { fileSize: 15 * 1024 * 1024, files: 1 } });
  app.register(rateLimit, { global: false });
  app.register(swagger, {
    openapi: {
      info: { title: "Cam Board API", version: "v1" },
      servers: [{ url: "/api/v1" }],
    },
  });
  app.register(swaggerUi, { routePrefix: "/api/v1/docs" });
  app.addHook("onSend", async (_r, reply, payload) => {
    reply.header(
      "Content-Security-Policy",
      "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'",
    );
    reply.header("X-Content-Type-Options", "nosniff");
    reply.header("X-Frame-Options", "DENY");
    reply.header("Referrer-Policy", "same-origin");
    return payload;
  });
  const users = () =>
    Number((db.prepare("SELECT count(*) c FROM users").get() as any).c);
  const setupPath = setupTokenPath;
  if (!users() && !fs.existsSync(setupPath)) {
    const token = crypto.randomBytes(32).toString("base64url");
    fs.writeFileSync(setupPath, token, { mode: 0o600 });
  }
  function audit(
    action: string,
    type: string,
    entity?: string,
    payload?: unknown,
  ) {
    db.prepare(
      "INSERT INTO audit_logs (id,action,entity_type,entity_id,payload,created_at) VALUES (?,?,?,?,?,?)",
    ).run(
      id(),
      action,
      type,
      entity || null,
      payload ? JSON.stringify(payload) : null,
      now(),
    );
  }
  function session(req: any) {
    const sid = req.cookies?.cb_session;
    if (!sid) return null;
    const s = db
      .prepare("SELECT * FROM sessions WHERE id=? AND expires_at>?")
      .get(sid, now()) as any;
    return s || null;
  }
  async function auth(req: any, reply: any) {
    const s = session(req);
    if (s) {
      (req as any).session = s;
      return;
    }
    const header = req.headers.authorization;
    if (header?.startsWith("Bearer ")) {
      const h = crypto
        .createHash("sha256")
        .update(header.slice(7))
        .digest("hex");
      const t = db
        .prepare(
          "SELECT * FROM api_tokens WHERE token_hash=? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at>?)",
        )
        .get(h, now()) as any;
      if (t) {
        (req as any).token = t;
        return;
      }
    }
    return reply.code(401).send({ error: "authentication required" });
  }
  async function csrf(req: any, reply: any) {
    if ((req as any).token) return;
    const s = (req as any).session;
    if (!s || req.headers["x-csrf-token"] !== s.csrf_token)
      return reply.code(403).send({ error: "invalid CSRF token" });
  }
  function tx(fn: () => void) {
    db.exec("BEGIN IMMEDIATE");
    try {
      fn();
      db.exec("COMMIT");
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  }
  function setting<T>(key: string, fallback: T): T {
    const row = db.prepare("SELECT value FROM app_settings WHERE key=?").get(key) as any;
    if (!row) return fallback;
    try { return JSON.parse(row.value) as T; } catch { return fallback; }
  }
  function saveSetting(key: string, value: unknown) {
    db.prepare("INSERT INTO app_settings (key,value,updated_at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at")
      .run(key, JSON.stringify(value), now());
  }
  function encryptionAvailable() {
    try {
      // Validate shape without persisting or exposing the key.
      encrypt("");
      return true;
    } catch { return false; }
  }
  function credentialConfigured(kind: string) {
    return !!db.prepare("SELECT 1 FROM encrypted_credentials WHERE kind=?").get(kind);
  }
  function ignoreExpiresAt() {
    return new Date(Date.now() + IGNORE_WINDOW_DAYS * 24 * 60 * 60 * 1000).toISOString();
  }
  function addIgnoredSourceItem(title: string, reason: string) {
    const createdAt = now();
    const expiresAt = ignoreExpiresAt();
    db.prepare("INSERT INTO ignored_source_items (id,normalized_text,reason,created_at,expires_at) VALUES (?,?,?,?,?) ON CONFLICT(normalized_text) DO UPDATE SET reason=excluded.reason,created_at=excluded.created_at,expires_at=excluded.expires_at")
      .run(id(), normalize(title), reason, createdAt, expiresAt);
    return expiresAt;
  }
  function storeCredential(kind: string, value: unknown) {
    const sealed = encrypt(JSON.stringify(value));
    db.prepare("INSERT INTO encrypted_credentials VALUES (?,?,?,?,?,?,?) ON CONFLICT(kind) DO UPDATE SET ciphertext=excluded.ciphertext,iv=excluded.iv,tag=excluded.tag,updated_at=excluded.updated_at")
      .run(id(), kind, sealed.ciphertext, sealed.iv, sealed.tag, now(), now());
  }
  function readCredential<T>(kind: string): T | null {
    const record = db.prepare("SELECT ciphertext,iv,tag FROM encrypted_credentials WHERE kind=?").get(kind) as any;
    if (!record) return null;
    return JSON.parse(decrypt(record)) as T;
  }
  function googleConfig() {
    const saved = setting<any>("google_calendar", { clientId: "", calendarId: "primary", pushUndatedTasks: true });
    let storedSecret = "";
    try { storedSecret = readCredential<{ clientSecret?: string }>("google_calendar")?.clientSecret || ""; } catch { /* unavailable encryption key is reported below */ }
    const clientId = process.env.GOOGLE_CLIENT_ID || saved.clientId || "";
    const clientSecret = process.env.GOOGLE_CLIENT_SECRET || storedSecret;
    const missing: string[] = [];
    if (!clientId) missing.push("GOOGLE_CLIENT_ID");
    if (!clientSecret) missing.push("GOOGLE_CLIENT_SECRET");
    return { clientId, clientSecret, calendarId: String(saved.calendarId || "primary"), missing, configured: missing.length === 0 };
  }
  function emailFromIdToken(idToken: unknown) {
    if (typeof idToken !== "string") return null;
    try {
      const payload = JSON.parse(Buffer.from(idToken.split(".")[1] || "", "base64url").toString("utf8"));
      return typeof payload.email === "string" && payload.email ? payload.email : null;
    } catch { return null; }
  }
  async function googleAccountEmail(accessToken: string, idToken?: string) {
    const fromIdToken = emailFromIdToken(idToken);
    if (fromIdToken) return fromIdToken;
    // This does not request an additional OAuth scope. Some Google grants allow userinfo
    // with the calendar access token; when they do not, the optional ID token above is used.
    try {
      const response = await googleFetch("https://openidconnect.googleapis.com/v1/userinfo", {
        headers: { authorization: `Bearer ${accessToken}` }, signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) return null;
      const profile = await response.json() as any;
      return typeof profile?.email === "string" && profile.email ? profile.email : null;
    } catch { return null; }
  }
  async function googleStatus() {
    const config = googleConfig();
    let token: GoogleTokens | null = null;
    try { token = readCredential<GoogleTokens>("google_calendar_tokens"); } catch { /* never expose encrypted credential errors or data */ }
    if (token && !token.account_email) {
      try {
        const active = await googleAccessToken();
        const account = await googleAccountEmail(active.access_token, active.id_token);
        if (account) {
          token = { ...active, account_email: account };
          storeCredential("google_calendar_tokens", token);
        }
      } catch { /* account discovery is optional and must not make status fail */ }
    }
    const status = setting<any>("google_calendar_status", { lastSyncAt: null, lastError: null });
    return {
      configured: config.configured,
      connected: !!token?.refresh_token,
      redirectUri: googleRedirectUri,
      calendarId: config.calendarId,
      account: token?.account_email || null,
      lastSyncAt: status.lastSyncAt || null,
      lastError: config.configured ? (status.lastError || null) : `Google client ID/secret not configured: ${config.missing.join(", ")}`,
      missing: config.missing,
    };
  }
  function saveGoogleStatus(lastError: string | null, lastSyncAt?: string | null) {
    const old = setting<any>("google_calendar_status", { lastSyncAt: null });
    saveSetting("google_calendar_status", { lastSyncAt: lastSyncAt === undefined ? old.lastSyncAt || null : lastSyncAt, lastError });
  }
  function googleState(sessionId: string) {
    const payload = Buffer.from(JSON.stringify({ sid: sessionId, nonce: crypto.randomBytes(18).toString("base64url"), exp: Date.now() + 10 * 60_000 })).toString("base64url");
    const signature = crypto.createHmac("sha256", googleStateKey).update(payload).digest("base64url");
    const state = `${payload}.${signature}`;
    db.prepare("DELETE FROM google_oauth_states WHERE expires_at<=?").run(now());
    db.prepare("INSERT INTO google_oauth_states (id,state_hash,session_id,expires_at,created_at) VALUES (?,?,?,?,?)")
      .run(id(), crypto.createHash("sha256").update(state).digest("hex"), sessionId, new Date(Date.now() + 10 * 60_000).toISOString(), now());
    return state;
  }
  function verifyGoogleState(state: unknown, sessionId: string) {
    if (typeof state !== "string") return false;
    const [payload, signature, extra] = state.split(".");
    if (!payload || !signature || extra) return false;
    const expected = crypto.createHmac("sha256", googleStateKey).update(payload).digest("base64url");
    if (signature.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) return false;
    let value: { sid?: string; exp?: number };
    try { value = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")); } catch { return false; }
    if (value.sid !== sessionId || typeof value.exp !== "number" || !Number.isFinite(value.exp) || value.exp < Date.now()) return false;
    const row = db.prepare("SELECT id FROM google_oauth_states WHERE state_hash=? AND session_id=? AND expires_at>?")
      .get(crypto.createHash("sha256").update(state).digest("hex"), sessionId, now()) as any;
    if (!row) return false;
    // Deleting before exchange makes a replay impossible even if the exchange is retried by a browser.
    db.prepare("DELETE FROM google_oauth_states WHERE id=?").run(row.id);
    return true;
  }
  async function googleTokenRequest(params: Record<string, string>) {
    const config = googleConfig();
    if (!config.configured) throw new Error(`Google client ID/secret not configured: ${config.missing.join(", ")}`);
    const response = await googleFetch("https://oauth2.googleapis.com/token", {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: config.clientId, client_secret: config.clientSecret, ...params }).toString(),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new Error(`Google token endpoint returned HTTP ${response.status}`);
    return await response.json() as any;
  }
  async function refreshGoogleTokens(tokens: GoogleTokens) {
    const result = await googleTokenRequest({ grant_type: "refresh_token", refresh_token: tokens.refresh_token });
    if (!result.access_token) throw new Error("Google token refresh returned no access token");
    const next: GoogleTokens = { ...tokens, access_token: String(result.access_token), refresh_token: String(result.refresh_token || tokens.refresh_token), expiry: new Date(Date.now() + Math.max(1, Number(result.expires_in || 3600)) * 1000).toISOString(), scope: result.scope || tokens.scope };
    storeCredential("google_calendar_tokens", next);
    return next;
  }
  async function googleAccessToken(forceRefresh = false) {
    const tokens = readCredential<GoogleTokens>("google_calendar_tokens");
    if (!tokens?.refresh_token) throw new Error("Google Calendar is not connected");
    if (forceRefresh || !tokens.access_token || Date.parse(tokens.expiry || "") <= Date.now() + 60_000) return await refreshGoogleTokens(tokens);
    return tokens;
  }
  async function googleApi(pathname: string, init: RequestInit = {}, retried = false): Promise<Response> {
    let tokens = await googleAccessToken(retried);
    let response = await googleFetch(`https://www.googleapis.com/calendar/v3${pathname}`, { ...init, headers: { "authorization": `Bearer ${tokens.access_token}`, "content-type": "application/json", ...(init.headers || {}) }, signal: AbortSignal.timeout(12_000) });
    if (response.status === 401 && !retried) return googleApi(pathname, init, true);
    return response;
  }
  function zonedParts(instant: string, timezone: string) {
    const parts = new Intl.DateTimeFormat("en-CA", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date(instant));
    const pick = (type: string) => parts.find((part) => part.type === type)?.value || "00";
    return { year: pick("year"), month: pick("month"), day: pick("day") };
  }
  /**
   * Preserve an instant while expressing it in the configured IANA zone.  Google
   * dates (as opposed to dateTimes) deliberately never pass through here: they
   * are calendar dates, not UTC midnights, and converting one would move it.
   */
  function googleDate(instant: string, timezone: string) {
    const { year, month, day } = zonedParts(instant, timezone);
    return `${year}-${month}-${day}`;
  }
  function zonedDateTime(instant: string, timezone: string) {
    const date = new Date(instant);
    if (!Number.isFinite(date.getTime())) return instant;
    const parts = new Intl.DateTimeFormat("en-CA", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }).formatToParts(date);
    const pick = (type: string) => parts.find((part) => part.type === type)?.value || "00";
    const year = pick("year"), month = pick("month"), day = pick("day"), hour = pick("hour"), minute = pick("minute"), second = pick("second");
    const localAsUtc = Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute), Number(second));
    const offsetMinutes = Math.round((localAsUtc - date.getTime()) / 60_000);
    const sign = offsetMinutes >= 0 ? "+" : "-";
    const offset = Math.abs(offsetMinutes);
    return `${year}-${month}-${day}T${hour}:${minute}:${second}${sign}${String(Math.floor(offset / 60)).padStart(2, "0")}:${String(offset % 60).padStart(2, "0")}`;
  }
  function nextGoogleDate(date: string) { const d = new Date(`${date}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + 1); return d.toISOString().slice(0, 10); }
  function googleEventPayload(entityType: "task" | "calendar_event", row: any) {
    const general = setting<any>("general", { timezone: "Asia/Kolkata", defaultEventDuration: 30 });
    const undatedTask = entityType === "task" && !row.due_at;
    // An undated task belongs to the capture day in the configured timezone,
    // regardless of a timezone inferred from its source text.
    const timezone = undatedTask ? (general.timezone || "Asia/Kolkata") : (row.temporal_timezone || general.timezone || "Asia/Kolkata");
    const hasWrittenTime = /\b(?:\d{1,2}(?::\d{2})?\s*(?:a\.?m\.?|p\.?m\.?)|[01]?\d:[0-5]\d|noon)\b/i.test(row.temporal_phrase || "");
    const timed = undatedTask ? false : entityType === "calendar_event" ? !row.all_day : !!row.scheduled_at || hasWrittenTime;
    const startAt = entityType === "calendar_event" ? row.start_at : (undatedTask ? row.created_at : (row.scheduled_at || row.due_at));
    const endAt = entityType === "calendar_event" ? row.end_at : new Date(Date.parse(startAt) + Number(general.defaultEventDuration || 30) * 60_000).toISOString();
    const description = [row.description || "", entityType === "task" ? `Cam Board task status: ${row.completed ? "completed" : "open"}` : "", undatedTask ? `Captured on: ${googleDate(row.created_at, timezone)}` : ""].filter(Boolean).join("\n\n");
    const event: any = { summary: undatedTask ? `${GOOGLE_UNDATED_TASK_PREFIX} ${row.title}` : row.title, description };
    if (timed) { event.start = { dateTime: zonedDateTime(startAt, timezone), timeZone: timezone }; event.end = { dateTime: zonedDateTime(endAt, timezone), timeZone: timezone }; }
    else { const start = googleDate(startAt, timezone); event.start = { date: start }; event.end = { date: entityType === "calendar_event" ? googleDate(endAt, timezone) : nextGoogleDate(start) }; }
    return event;
  }
  async function syncGoogleCalendar() {
    const config = googleConfig();
    if (!config.configured) throw new Error(`Google client ID/secret not configured: ${config.missing.join(", ")}`);
    if (!credentialConfigured("google_calendar_tokens")) throw new Error("Google Calendar is not connected");
    const pushUndatedTasks = setting<any>("google_calendar", { pushUndatedTasks: true }).pushUndatedTasks !== false;
    const desired = [
      ...(db.prepare("SELECT * FROM tasks WHERE deleted_at IS NULL AND completed=0 AND (due_at IS NOT NULL OR ?)").all(pushUndatedTasks ? 1 : 0) as any[]).map((row) => ({ entityType: "task" as const, row })),
      ...(db.prepare("SELECT * FROM calendar_events").all() as any[]).map((row) => ({ entityType: "calendar_event" as const, row })),
    ];
    const wanted = new Set(desired.map((item) => `${item.entityType}:${item.row.id}`));
    const mappings = db.prepare("SELECT * FROM google_event_mappings").all() as any[];
    const summary = { created: 0, updated: 0, deleted: 0, unchanged: 0 };
    try {
      for (const mapping of mappings) if (!wanted.has(`${mapping.entity_type}:${mapping.entity_id}`)) {
        const response = await googleApi(`/calendars/${encodeURIComponent(config.calendarId)}/events/${encodeURIComponent(mapping.google_event_id)}`, { method: "DELETE" });
        if (!response.ok && response.status !== 404) throw new Error(`Google Calendar delete returned HTTP ${response.status}`);
        db.prepare("DELETE FROM google_event_mappings WHERE id=?").run(mapping.id); summary.deleted++;
      }
      for (const item of desired) {
        const payload = googleEventPayload(item.entityType, item.row);
        const fingerprint = crypto.createHash("sha256").update(JSON.stringify(payload)).digest("hex");
        const mapping = db.prepare("SELECT * FROM google_event_mappings WHERE entity_type=? AND entity_id=?").get(item.entityType, item.row.id) as any;
        if (mapping?.fingerprint === fingerprint) { summary.unchanged++; continue; }
        if (mapping) {
          const response = await googleApi(`/calendars/${encodeURIComponent(config.calendarId)}/events/${encodeURIComponent(mapping.google_event_id)}`, { method: "PATCH", body: JSON.stringify(payload) });
          if (response.status === 404) { db.prepare("DELETE FROM google_event_mappings WHERE id=?").run(mapping.id); }
          else if (!response.ok) throw new Error(`Google Calendar update returned HTTP ${response.status}`);
          else { db.prepare("UPDATE google_event_mappings SET fingerprint=?,updated_at=? WHERE id=?").run(fingerprint, now(), mapping.id); summary.updated++; continue; }
        }
        const response = await googleApi(`/calendars/${encodeURIComponent(config.calendarId)}/events`, { method: "POST", body: JSON.stringify(payload) });
        if (!response.ok) throw new Error(`Google Calendar create returned HTTP ${response.status}`);
        const created = await response.json() as any;
        if (!created?.id) throw new Error("Google Calendar create returned no event id");
        db.prepare("INSERT INTO google_event_mappings (id,entity_type,entity_id,google_event_id,fingerprint,created_at,updated_at) VALUES (?,?,?,?,?,?,?)").run(id(), item.entityType, item.row.id, String(created.id), fingerprint, now(), now());
        summary.created++;
      }
      saveGoogleStatus(null, now()); return summary;
    } catch (error) { const message = error instanceof Error ? error.message : "Google Calendar sync failed"; saveGoogleStatus(message); throw error; }
  }
  function defaultGooglePullRange() {
    return {
      from: new Date(Date.now() - 30 * 24 * 60 * 60_000),
      to: new Date(Date.now() + 90 * 24 * 60 * 60_000),
    };
  }
  async function pullGoogleEvents(range = defaultGooglePullRange()) {
    if (!credentialConfigured("google_calendar_tokens")) return { events: [], error: null };
    const config = googleConfig();
    if (!config.configured) return { events: [], error: `Google client ID/secret not configured: ${config.missing.join(", ")}` };
    try {
      const response = await googleApi(`/calendars/${encodeURIComponent(config.calendarId)}/events?singleEvents=true&orderBy=startTime&timeMin=${encodeURIComponent(range.from.toISOString())}&timeMax=${encodeURIComponent(range.to.toISOString())}`);
      if (!response.ok) throw new Error(`Google Calendar pull returned HTTP ${response.status}`);
      const result = await response.json() as any;
      const sourceEvents = Array.isArray(result.items) ? result.items : [];
      // Existing connections created before account_email was stored may not have an ID
      // token. A self-owned event provides the same account identity without any new scope.
      const ownerEmail = sourceEvents.map((event: any) => [event.organizer, event.creator])
        .flat().find((person: any) => person?.self === true && typeof person.email === "string")?.email;
      if (ownerEmail) {
        const tokens = readCredential<GoogleTokens>("google_calendar_tokens");
        if (tokens && !tokens.account_email) storeCredential("google_calendar_tokens", { ...tokens, account_email: ownerEmail });
      }
      const timezone = setting<any>("general", { timezone: "Asia/Kolkata" }).timezone || "Asia/Kolkata";
      const mappings = db.prepare("SELECT entity_type,entity_id,google_event_id FROM google_event_mappings").all() as any[];
      const mappedByGoogleId = new Map(mappings.map((mapping) => [mapping.google_event_id, mapping]));
      return { events: sourceEvents.map((event: any) => {
        const mapping = mappedByGoogleId.get(event.id) as any;
        return {
          id: `google:${event.id}`,
          google_event_id: event.id,
          title: event.summary || "Untitled event",
          description: event.description || "",
          // Timed events are expressed in the configured zone at the API
          // boundary. Date-only all-day events stay literal calendar dates.
          start_at: event.start?.dateTime ? zonedDateTime(event.start.dateTime, timezone) : event.start?.date || null,
          end_at: event.end?.dateTime ? zonedDateTime(event.end.dateTime, timezone) : event.end?.date || null,
          all_day: !!event.start?.date,
          source: "google" as const,
          mapped_entity_type: mapping?.entity_type || null,
          mapped_entity_id: mapping?.entity_id || null,
        };
      }), error: null };
    } catch (error) { const message = error instanceof Error ? error.message : "Google Calendar pull failed"; saveGoogleStatus(message); return { events: [], error: message }; }
  }
  function queueGoogleSync() {
    if (credentialConfigured("google_calendar_tokens")) void syncGoogleCalendar().catch(() => undefined);
  }
  function captureSettings(): CaptureSettings {
    const row = db.prepare("SELECT * FROM automation_schedule WHERE id='default'").get() as any || {};
    const whole = (value: unknown, fallback: number, min: number, max: number) => Number.isFinite(Number(value)) ? Math.max(min, Math.min(max, Math.floor(Number(value)))) : fallback;
    return {
      maxStreamDurationSeconds: whole(row.max_stream_duration_seconds, defaultCaptureSettings.maxStreamDurationSeconds, 3, 60),
      captureTimeoutSeconds: whole(row.capture_timeout_seconds, defaultCaptureSettings.captureTimeoutSeconds, 3, 60),
      candidateFrameCount: whole(row.candidate_frame_count, defaultCaptureSettings.candidateFrameCount, 1, 12),
      captureRetries: whole(row.capture_retries, defaultCaptureSettings.captureRetries, 0, 3),
      minIntervalSeconds: whole(row.min_capture_interval_seconds, defaultCaptureSettings.minIntervalSeconds, 30, 86400),
      dailyCap: whole(row.daily_capture_cap, defaultCaptureSettings.dailyCap, 1, 1000),
    };
  }
  function cameraCaptureStats() {
    const dayStart = new Date(); dayStart.setUTCHours(0, 0, 0, 0);
    const latest = db.prepare("SELECT created_at FROM (SELECT created_at FROM scan_jobs WHERE source='camera' UNION ALL SELECT created_at FROM calibration_frames WHERE source='camera') ORDER BY created_at DESC LIMIT 1").get() as any;
    const today = db.prepare("SELECT count(*) AS count FROM (SELECT created_at FROM scan_jobs WHERE source='camera' AND created_at>=? UNION ALL SELECT created_at FROM calibration_frames WHERE source='camera' AND created_at>=?)").get(dayStart.toISOString(), dayStart.toISOString()) as any;
    return { lastCaptureAt: latest?.created_at || null, capturesToday: Number(today?.count || 0) };
  }
  async function cameraStatus() {
    const status = await adapter.status(); const stats = cameraCaptureStats();
    // A failed boot reconnect must remain visible even if no in-memory client exists.
    const saved = db.prepare("SELECT status,last_error,device_id FROM camera_connections WHERE id='eufy'").get() as any;
    const unavailableDespiteCredential = credentialConfigured("eufy") && status.status === "not_configured" && saved?.status === "error";
    return {
      ...(unavailableDespiteCredential ? { ...status, status: "error", detail: saved.last_error, lastError: saved.last_error, deviceId: status.deviceId || saved.device_id || undefined } : status),
      capture_in_progress: captureLock.active,
      last_capture_at: stats.lastCaptureAt,
      captures_today: stats.capturesToday,
    };
  }
  function enforceCaptureLimits(settings: CaptureSettings) {
    const stats = cameraCaptureStats();
    if (stats.capturesToday >= settings.dailyCap) throw new Error(`daily_capture_cap: ${settings.dailyCap} captures per day reached`);
    if (stats.lastCaptureAt && Date.now() - Date.parse(stats.lastCaptureAt) < settings.minIntervalSeconds * 1000) throw new Error(`capture_rate_limited: wait ${settings.minIntervalSeconds} seconds between captures`);
  }
  async function ensureSavedCameraConnected(deviceId: string) {
    const status = await adapter.status();
    if (status.status !== "connected") {
      const encrypted = db.prepare("SELECT ciphertext,iv,tag FROM encrypted_credentials WHERE kind='eufy'").get() as any;
      if (!encrypted) throw new Error("not_configured");
      const credentials = JSON.parse(decrypt(encrypted));
      await adapter.connect(credentials);
    }
    const connected = await adapter.status();
    if (connected.status !== "connected") throw new Error(connected.lastError || "Eufy camera is not connected");
    if (!(await adapter.listDevices()).some((device) => device.serial === deviceId)) throw new Error("selected_camera_not_available");
  }
  function persistCameraStatus(status: any) {
    const prior = db.prepare("SELECT device_id FROM camera_connections WHERE id='eufy'").get() as any;
    db.prepare("INSERT INTO camera_connections VALUES (?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET adapter=excluded.adapter,status=excluded.status,device_id=excluded.device_id,last_error=excluded.last_error,updated_at=excluded.updated_at")
      .run("eufy", "eufy", status.status, status.deviceId || prior?.device_id || null, status.lastError || status.detail || null, now(), now());
  }
  async function reconnectSavedCamera(force = false) {
    const connection = db.prepare("SELECT status,device_id FROM camera_connections WHERE id='eufy'").get() as any;
    const encrypted = db.prepare("SELECT ciphertext,iv,tag FROM encrypted_credentials WHERE kind='eufy'").get() as any;
    if (!encrypted) throw new Error("not_configured");
    if (!force && connection?.status !== "connected") return await cameraStatus();
    try {
      // Keep plaintext credentials in this narrow scope only; never log or return them.
      const credentials = JSON.parse(decrypt(encrypted));
      await adapter.connect(credentials);
      if (connection?.device_id) await adapter.selectDevice(connection.device_id);
      const status = await adapter.status();
      if (status.status !== "connected") throw new Error(status.lastError || `camera reconnect ended in ${status.status}`);
      persistCameraStatus(status);
      return await cameraStatus();
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      persistCameraStatus({ status: "error", deviceId: connection?.device_id, lastError: reason });
      throw new Error(reason);
    }
  }
  // Fastify waits for this hook before binding the listener, so a persisted connected
  // Eufy setup is restored after a container restart rather than looking unconfigured.
  if (!opts.adapter || opts.reconnectOnBoot) app.addHook("onReady", async () => {
    const connection = db.prepare("SELECT status FROM camera_connections WHERE id='eufy'").get() as any;
    if (credentialConfigured("eufy") && connection?.status === "connected") {
      try { await reconnectSavedCamera(); }
      catch (error) { app.log.warn({ error: error instanceof Error ? error.message : String(error) }, "saved Eufy camera reconnect failed"); }
    }
  });
  app.get("/api/v1/health", async () => ({
    ok: true,
    service: "cam-board",
    time: now(),
  }));
  app.get("/api/v1/openapi.json", async () => app.swagger());
  app.get("/api/v1/setup/status", async () => ({ needsSetup: users() === 0 }));
  app.post(
    "/api/v1/setup",
    { config: { rateLimit: { max: 5, timeWindow: "1 minute" } } },
    async (req: any, reply) => {
      if (users()) return reply.code(409).send({ error: "setup completed" });
      const b = req.body as any;
      if (
        !b?.token ||
        !b.email ||
        typeof b.password !== "string" ||
        b.password.length < 12
      )
        return reply
          .code(400)
          .send({
            error: "email, a 12+ character password and setup token required",
          });
      if (
        !fs.existsSync(setupPath) ||
        !crypto.timingSafeEqual(
          Buffer.from(b.token),
          Buffer.from(fs.readFileSync(setupPath, "utf8").trim()),
        )
      )
        return reply.code(403).send({ error: "invalid setup token" });
      const uid = id();
      db.prepare("INSERT INTO users VALUES (?,?,?,?,?,?)").run(
        uid,
        b.email.toLowerCase(),
        await argon2.hash(b.password, { type: argon2.argon2id }),
        "admin",
        now(),
        now(),
      );
      fs.rmSync(setupPath);
      audit("setup", "user", uid);
      return { ok: true };
    },
  );
  app.post(
    "/api/v1/auth/login",
    {
      config: {
        rateLimit: {
          max: 8,
          timeWindow: "15 minutes",
          keyGenerator: (r: any) => r.ip,
        },
      },
    },
    async (req: any, reply) => {
      const b = req.body as any;
      const u =
        b?.email &&
        (db
          .prepare("SELECT * FROM users WHERE email=?")
          .get(String(b.email).toLowerCase()) as any);
      if (
        !u ||
        !(await argon2.verify(u.password_hash, String(b?.password || "")))
      )
        return reply.code(401).send({ error: "invalid credentials" });
      const sid = id(),
        csrf = crypto.randomBytes(24).toString("base64url"),
        expires = new Date(Date.now() + 7 * 864e5).toISOString();
      db.prepare("INSERT INTO sessions VALUES (?,?,?,?,?)").run(
        sid,
        u.id,
        csrf,
        expires,
        now(),
      );
      reply.setCookie("cb_session", sid, {
        httpOnly: true,
        sameSite: "lax",
        secure: process.env.NODE_ENV === "production",
        path: "/",
        expires: new Date(expires),
      });
      audit("login", "user", u.id);
      return { csrfToken: csrf, user: { id: u.id, email: u.email } };
    },
  );
  app.post(
    "/api/v1/auth/logout",
    { preHandler: [auth, csrf] },
    async (req: any, reply) => {
      db.prepare("DELETE FROM sessions WHERE id=?").run(
        (req as any).session.id,
      );
      reply.clearCookie("cb_session", { path: "/" });
      return { ok: true };
    },
  );
  app.get("/api/v1/auth/me", { preHandler: auth }, async (req: any) => {
    const s = (req as any).session;
    const u =
      s &&
      db.prepare("SELECT id,email,role FROM users WHERE id=?").get(s.user_id);
    return { user: u, csrfToken: s?.csrf_token };
  });
  app.get("/api/v1/tasks", { preHandler: auth }, async (req: any) => {
    const q = req.query as any;
    let sql = "SELECT * FROM tasks WHERE deleted_at IS NULL";
    const p: any[] = [];
    if (q.completed !== undefined) {
      sql += " AND completed=?";
      p.push(q.completed === "true" ? 1 : 0);
    }
    if (q.q) {
      sql += " AND (title LIKE ? OR description LIKE ?)";
      p.push(`%${q.q}%`, `%${q.q}%`);
    }
    if (q.source && ["whiteboard", "manual", "hermes"].includes(q.source)) {
      sql += " AND source=?";
      p.push(q.source);
    }
    if (q.priority && ["low", "normal", "high", "urgent"].includes(q.priority)) {
      sql += " AND priority=?";
      p.push(q.priority);
    }
    sql +=
      " ORDER BY " +
      (["due_at", "created_at", "updated_at", "priority", "title"].includes(
        q.sort,
      )
        ? q.sort
        : "updated_at") +
      " " +
      (q.order === "asc" ? "ASC" : "DESC");
    return {
      tasks: db
        .prepare(sql)
        .all(...p)
        .map(taskOut),
    };
  });
  function taskOut(t: any) {
    return {
      ...t,
      completed: !!t.completed,
      manualEdited: !!t.manual_edited,
      inferred: !!t.temporal_inferred,
      tags: JSON.parse(t.tags || "[]"),
      subtasks: JSON.parse(t.subtasks || "[]"),
    };
  }
  app.post(
    "/api/v1/tasks",
    { preHandler: [auth, csrf] },
    async (req: any, reply) => {
      const p = taskCreateSchema.safeParse(req.body);
      if (!p.success) return reply.code(400).send({ error: p.error.flatten() });
      const x = p.data,
        tid = id();
      db.prepare(
        "INSERT INTO tasks (id,title,description,source,priority,completed,due_at,scheduled_at,category_id,tags,subtasks,manual_edited,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
      ).run(
        tid,
        x.title,
        x.description || "",
        x.source || "manual",
        x.priority || "normal",
        0,
        x.dueAt || null,
        x.scheduledAt || null,
        x.categoryId || null,
        JSON.stringify(x.tags || []),
        JSON.stringify(x.subtasks || []),
        1,
        now(),
        now(),
      );
      audit("create", "task", tid);
      queueGoogleSync();
      return reply
        .code(201)
        .send({
          task: taskOut(db.prepare("SELECT * FROM tasks WHERE id=?").get(tid)),
        });
    },
  );
  app.patch(
    "/api/v1/tasks/:id",
    { preHandler: [auth, csrf] },
    async (req: any, reply) => {
      const old = db
        .prepare("SELECT * FROM tasks WHERE id=? AND deleted_at IS NULL")
        .get(req.params.id) as any;
      if (!old) return reply.code(404).send({ error: "not found" });
      const b = req.body as any;
      const allowed = [
        "title",
        "description",
        "priority",
        "dueAt",
        "scheduledAt",
        "categoryId",
        "tags",
        "subtasks",
        "completed",
      ];
      const n = { ...taskOut(old) };
      for (const k of allowed) if (k in b) (n as any)[k] = b[k];
      if (!n.title) return reply.code(400).send({ error: "title required" });
      tx(() => {
        db.prepare(
          "UPDATE tasks SET title=?,description=?,priority=?,due_at=?,scheduled_at=?,category_id=?,tags=?,subtasks=?,completed=?,manual_edited=1,updated_at=? WHERE id=?",
        ).run(
          n.title,
          n.description,
          n.priority,
          n.dueAt || null,
          n.scheduledAt || null,
          n.categoryId || null,
          JSON.stringify(n.tags || []),
          JSON.stringify(n.subtasks || []),
          n.completed ? 1 : 0,
          now(),
          old.id,
        );
        db.prepare("INSERT INTO task_revisions VALUES (?,?,?,?,?,?)").run(
          id(),
          old.id,
          "update",
          JSON.stringify(taskOut(old)),
          JSON.stringify(n),
          now(),
        );
      });
      audit("update", "task", old.id);
      queueGoogleSync();
      return {
        task: taskOut(db.prepare("SELECT * FROM tasks WHERE id=?").get(old.id)),
      };
    },
  );
  app.delete(
    "/api/v1/tasks/:id",
    { preHandler: [auth, csrf] },
    async (req: any, reply) => {
      const t = db
        .prepare("SELECT * FROM tasks WHERE id=? AND deleted_at IS NULL")
        .get(req.params.id) as any;
      if (!t) return reply.code(404).send({ error: "not found" });
      tx(() => {
        db.prepare("UPDATE tasks SET deleted_at=?,updated_at=? WHERE id=?").run(
          now(),
          now(),
          t.id,
        );
        addIgnoredSourceItem(t.title, "manually deleted task");
      });
      audit("delete", "task", t.id);
      queueGoogleSync();
      return { ok: true };
    },
  );
  app.post(
    "/api/v1/tasks/:id/restore",
    { preHandler: [auth, csrf] },
    async (req: any, reply) => {
      db.prepare(
        "UPDATE tasks SET deleted_at=NULL,updated_at=? WHERE id=?",
      ).run(now(), req.params.id);
      audit("restore", "task", req.params.id);
      queueGoogleSync();
      return { ok: true };
    },
  );
  app.get(
    "/api/v1/tasks/:id/revisions",
    { preHandler: auth },
    async (req: any) => ({
      revisions: db
        .prepare(
          "SELECT * FROM task_revisions WHERE task_id=? ORDER BY created_at DESC",
        )
        .all(req.params.id),
    }),
  );
  const progress = new Map<string, string>();
  async function preprocess(scanId: string, filePath: string, quad: { x: number; y: number }[] | null) {
    const processedPath = path.join(uploadsDir, `${scanId}.processed.png`);
    const transformedPath = path.join(uploadsDir, `${scanId}.transformed.jpg`);
    try {
      const args = [preprocessWorker, filePath, processedPath, "--transformed", transformedPath];
      if (quad) args.push("--quad", JSON.stringify(quad));
      const { stdout } = await execFileAsync(
        process.env.PYTHON_BIN || "python3",
        args,
        { encoding: "utf8", maxBuffer: 1024 * 1024 },
      );
      const result = JSON.parse(String(stdout).trim());
      if (
        typeof result?.score !== "number" ||
        !Array.isArray(result.issues) ||
        !fs.existsSync(processedPath) || !fs.existsSync(transformedPath)
      )
        throw new Error("worker returned incomplete preprocessing output");
      const quality = { ...result, issues: result.issues.map(String), calibration: quad ? "saved quad perspective-transformed before preprocessing and vision" : "no calibration saved; full frame used" };
      return {
        processedPath,
        transformedPath,
        quality,
        good: quality.score >= 0.7 && quality.issues.length === 0 ? 1 : 0,
      };
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return {
        processedPath: null,
        transformedPath: null,
        quality: {
          score: 0,
          issues: [`OpenCV preprocessing failed; original retained: ${detail}`],
          calibration: quad ? "saved quad could not be transformed; original frame retained" : "no calibration saved; full frame used",
        },
        good: 0,
      };
    }
  }
  async function processScan(scanId: string, filePath: string) {
    // Capture time belongs to the scan job. It is deliberately read once rather than
    // taking a fresh server "now" while the vision provider is responding.
    const scan = db.prepare("SELECT created_at,source,calibration_requested FROM scan_jobs WHERE id=?").get(scanId) as any;
    const captureAt = scan?.created_at || now();
    const source = scan?.source;
    // Camera scans always use the saved quad. Uploads opt in through the multipart field.
    const savedCalibration = source === "camera" || !!scan?.calibration_requested
      ? db.prepare("SELECT quad FROM camera_calibration WHERE id='default'").get() as any
      : null;
    const quad = savedCalibration ? JSON.parse(savedCalibration.quad) as { x: number; y: number }[] : null;
    const timezone = (db.prepare("SELECT timezone FROM automation_schedule WHERE id='default'").get() as any)?.timezone || "Asia/Kolkata";
    const step = (x: string) => {
      progress.set(scanId, x);
      db.prepare("UPDATE scan_jobs SET progress=? WHERE id=?").run(x, scanId);
    };
    let providerResponse: string | null = null;
    let modelResponse: string | null = null;
    let validatedJson: string | null = null;
    let coercedItems = 0;
    try {
      step("preprocessing");
      const preprocessing = await preprocess(scanId, filePath, quad);
      db.prepare("INSERT INTO camera_snapshots (id,scan_id,path,transformed_path,processed_path,quality,good,calibration_applied,calibration_quad,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)").run(
        id(),
        scanId,
        filePath,
        preprocessing.transformedPath,
        preprocessing.processedPath,
        JSON.stringify(preprocessing.quality),
        preprocessing.good,
        quad ? 1 : 0,
        quad ? JSON.stringify(quad) : null,
        now(),
      );
      step("analysing");
      const base = process.env.VISION_BASE_URL,
        key = process.env.VISION_API_KEY,
        model = process.env.VISION_MODEL;
      if (!base || !key || !model) {
        db.prepare(
          "UPDATE scan_jobs SET status='pending_vision',progress='done',finished_at=? WHERE id=?",
        ).run(now(), scanId);
        progress.set(scanId, "done");
        return;
      }
      // Vision deliberately receives the rectified frame, never the raw skewed photo.
      const image = fs.readFileSync(preprocessing.transformedPath || filePath).toString("base64");
      const prompt = `Return JSON only. The top-level object MUST include detected_items as an array. Use this shape: {scan_id,image_quality:{score,issues},detected_items:[{original_text,normalized_title,description,item_type,explicit_date_time,due,estimated_duration_minutes,priority,completed,confidence,bbox,ambiguities,suggested_actions}]}. scan_id=${scanId}

item_type MUST be exactly one of: task, calendar_event, reminder, note, unknown. Headings, titles, separators, arrows and group labels MUST be note. Completion markings are critical: set completed:true for a strikethrough, a line drawn THROUGH text, an X/cross through text, a drawn tick/checkmark, the written words "done" or "completed", a ✅, or a ticked checkbox. Underline alone is emphasis and MUST NOT mean completed. A completed item is still a task with completed:true. Extract every written temporal expression separately from normalized_title: normalized_title must contain only the clean actionable title, while explicit_date_time contains the exact raw temporal phrase (for example "Friday 4pm", "by 20th", "tomorrow", "daily 9:30am"). For deadline wording beginning with "by", also put the raw phrase in due. Do not normalize, calculate, or convert dates/times to ISO. Do not invent a date or time: use null when no temporal words are written. A line marked MEETING is a calendar_event; daily/every day remains in explicit_date_time.`;
      let parsed: any;
      let lastError: unknown;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const res = await fetch(
            base.replace(/\/$/, "") + "/chat/completions",
            {
              method: "POST",
              headers: {
                Authorization: `Bearer ${key}`,
                "Content-Type": "application/json",
              },
              body: JSON.stringify({
                model,
                messages: [
                  {
                    role: "user",
                    content: [
                      { type: "text", text: prompt },
                      {
                        type: "image_url",
                        image_url: { url: "data:image/jpeg;base64," + image },
                      },
                    ],
                  },
                ],
                response_format: { type: "json_object" },
              }),
            },
          );
          providerResponse = await res.text();
          if (!res.ok) throw new Error("vision provider HTTP " + res.status);
          let response: any;
          try {
            response = JSON.parse(providerResponse);
          } catch {
            throw new Error("vision provider returned a non-JSON HTTP response");
          }
          modelResponse = response?.choices?.[0]?.message?.content;
          if (typeof modelResponse !== "string") {
            throw new Error("vision provider response did not contain model text");
          }
          const normalized = parseVisionResult(modelResponse, scanId);
          parsed = normalized.result;
          coercedItems = normalized.coercedItemCount;
          validatedJson = JSON.stringify({
            ...parsed,
            coerced_item_count: coercedItems,
          });
          break;
        } catch (error) {
          lastError = error;
          if (attempt === 1) {
            throw new Error(
              "vision provider returned invalid JSON: " + String(error),
            );
          }
        }
      }
      if (!parsed) {
        throw new Error("vision provider returned invalid JSON: " + String(lastError));
      }
      step("reconciling");
      const summary = { detected: parsed.detected_items.length, created: 0, sentToReview: 0, skippedUnchanged: 0, completed: 0, ignored: 0 };
      const reconciliation = setting("reconciliation", { autoReopenFromWhiteboard: false });
      tx(() => {
        const queueReview = (kind: string, payload: unknown) => {
          db.prepare("INSERT INTO review_queue VALUES (?,?,?,?,?,?,?)").run(id(), scanId, kind, JSON.stringify(payload), "pending", now(), null);
          summary.sentToReview++;
        };
        const mapItem = (whiteboardItemId: string, taskId: string) => {
          db.prepare("INSERT OR IGNORE INTO source_mappings VALUES (?,?,?,?,?,?)").run(id(), whiteboardItemId, taskId, scanId, now(), now());
        };
        const setCompletion = (task: any, completed: boolean, reason: string) => {
          if (!!task.completed === completed) return false;
          const before = taskOut(task);
          const after = { ...before, completed, reconciliationReason: reason };
          db.prepare("UPDATE tasks SET completed=?,updated_at=? WHERE id=?").run(completed ? 1 : 0, now(), task.id);
          db.prepare("INSERT INTO task_revisions VALUES (?,?,?,?,?,?)").run(id(), task.id, completed ? "completed_from_whiteboard" : "reopened_from_whiteboard", JSON.stringify(before), JSON.stringify(after), now());
          audit(completed ? "completed_from_whiteboard" : "reopened_from_whiteboard", "task", task.id, { scanId, reason });
          if (completed) summary.completed++;
          return true;
        };
        const reconcileMatchedTask = (task: any, whiteboardItemId: string, item: any, title: string, temporal: any) => {
          mapItem(whiteboardItemId, task.id);
          if (item.completed && !task.completed) {
            setCompletion(task, true, "completed from whiteboard strikethrough/checkmark/done marking");
            return;
          }
          if (!item.completed && task.completed) {
            if (reconciliation.autoReopenFromWhiteboard === true) {
              setCompletion(task, false, "reopened from clearly active whiteboard item (automatic reopen enabled)");
            } else {
              queueReview("completed_task_reappeared_active", { item, taskId: task.id, reason: "completed task reappeared unstruck; automatic reopen is disabled" });
            }
            return;
          }
          if (task.manual_edited || item.confidence < 0.85) {
            summary.skippedUnchanged++;
            return;
          }
          const changed = task.title !== title || task.description !== (item.description || "") || task.priority !== (item.priority || "normal") || task.due_at !== temporal.dueAt || task.scheduled_at !== temporal.scheduledAt;
          if (!changed) { summary.skippedUnchanged++; return; }
          db.prepare("UPDATE tasks SET title=?,description=?,priority=?,due_at=?,scheduled_at=?,temporal_phrase=?,temporal_timezone=?,temporal_inferred=?,updated_at=? WHERE id=?").run(title, item.description || "", item.priority || "normal", temporal.dueAt, temporal.scheduledAt, temporal.temporalPhrase, temporal.timezone, temporal.inferred ? 1 : 0, now(), task.id);
        };
        db.prepare(
          "INSERT INTO scan_results (id,scan_id,raw_json,validated_json,coerced_items,created_at) VALUES (?,?,?,?,?,?)",
        ).run(
          id(),
          scanId,
          JSON.stringify({
            provider_response: providerResponse,
            model_response: modelResponse,
          }),
          validatedJson,
          coercedItems,
          now(),
        );
        for (const item of parsed.detected_items) {
          if (item.item_type !== "task" && item.item_type !== "reminder" && item.item_type !== "calendar_event")
            continue;
          const temporalPhrase = item.explicit_date_time || item.due || null;
          const temporal = resolveTemporal(temporalPhrase, captureAt, timezone);
          const ambiguities = [...item.ambiguities, ...(temporal.ambiguity ? [temporal.ambiguity] : [])];
          const title = cleanTitle(item.normalized_title, temporalPhrase, item.item_type);
          const norm = normalize(title);
          const candidate = db
            .prepare(
              "SELECT w.*,m.task_id,t.manual_edited,t.completed FROM whiteboard_items w JOIN source_mappings m ON m.whiteboard_item_id=w.id LEFT JOIN tasks t ON t.id=m.task_id WHERE w.normalized_text=? ORDER BY w.created_at DESC LIMIT 1",
            )
            .get(norm) as any;
          const ignored = !!db.prepare("SELECT 1 FROM ignored_source_items WHERE normalized_text=? AND expires_at>?").get(norm, now());
          let matchedTask: any = null;
          if (candidate?.task_id) matchedTask = db.prepare("SELECT * FROM tasks WHERE id=? AND deleted_at IS NULL").get(candidate.task_id) as any;
          if (!matchedTask) {
            const near = db.prepare("SELECT * FROM tasks WHERE deleted_at IS NULL").all() as any[];
            const match = near.map((t) => ({ ...t, s: similarity(t.title, norm) })).sort((a, b) => b.s - a.s)[0];
            if (match && match.s >= 0.7) matchedTask = match;
          }
          // An ignore only prevents a new task. Matching happens first so a visible
          // completion marking can always reconcile an already-known task.
          if (ignored) {
            if (matchedTask && item.completed && !matchedTask.completed) {
              const wid = id();
              db.prepare("INSERT INTO whiteboard_items (id,scan_id,original_text,normalized_text,bbox,confidence,status,temporal_phrase,resolved_due_at,resolved_scheduled_at,temporal_timezone,temporal_inferred,ambiguities,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
                .run(wid, scanId, item.original_text, norm, JSON.stringify(item.bbox || null), item.confidence, "seen", temporal.temporalPhrase, temporal.dueAt, temporal.scheduledAt, temporal.timezone, temporal.inferred ? 1 : 0, JSON.stringify(ambiguities), now());
              reconcileMatchedTask(matchedTask, wid, item, title, temporal);
            } else summary.ignored++;
            continue;
          }
          const wid = id();
          db.prepare(
            "INSERT INTO whiteboard_items (id,scan_id,original_text,normalized_text,bbox,confidence,status,temporal_phrase,resolved_due_at,resolved_scheduled_at,temporal_timezone,temporal_inferred,ambiguities,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
          ).run(
            wid,
            scanId,
            item.original_text,
            norm,
            JSON.stringify(item.bbox || null),
            item.confidence,
            "seen",
            temporal.temporalPhrase,
            temporal.dueAt,
            temporal.scheduledAt,
            temporal.timezone,
            temporal.inferred ? 1 : 0,
            JSON.stringify(ambiguities),
            now(),
          );
          if (item.item_type === "calendar_event") {
            if (!temporal.scheduledAt) {
              queueReview("calendar_event_without_start", { item, temporal, ambiguities });
              continue;
            }
            const duration = item.estimated_duration_minutes || Number(process.env.CALENDAR_DEFAULT_DURATION_MINUTES || "30");
            const inferred = temporal.inferred || !item.estimated_duration_minutes;
            const endAt = new Date(new Date(temporal.scheduledAt).getTime() + duration * 60_000).toISOString();
            const existing = db.prepare("SELECT id FROM calendar_events WHERE lower(title)=lower(?) ORDER BY updated_at DESC LIMIT 1").get(title) as any;
            if (existing && item.confidence >= 0.85) {
              db.prepare("UPDATE calendar_events SET description=?,start_at=?,end_at=?,rrule=?,temporal_phrase=?,temporal_timezone=?,temporal_inferred=?,updated_at=? WHERE id=?").run(item.description || "", temporal.scheduledAt, endAt, temporal.rrule, temporal.temporalPhrase, temporal.timezone, inferred ? 1 : 0, now(), existing.id);
            } else if (!existing && item.confidence >= 0.85) {
              db.prepare("INSERT INTO calendar_events (id,title,description,start_at,end_at,all_day,category_id,rrule,task_id,temporal_phrase,temporal_timezone,temporal_inferred,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run(id(), title, item.description || "", temporal.scheduledAt, endAt, 0, null, temporal.rrule, null, temporal.temporalPhrase, temporal.timezone, inferred ? 1 : 0, now(), now());
              summary.created++;
            } else {
              queueReview("low_confidence", { item, temporal, ambiguities });
            }
            continue;
          }
          if (candidate?.task_id) {
            if (matchedTask) reconcileMatchedTask(matchedTask, wid, item, title, temporal);
            else summary.skippedUnchanged++;
            continue;
          }
          if (matchedTask) {
            if (matchedTask.s < 0.88)
              queueReview("ambiguous_match", { item, taskId: matchedTask.id, similarity: matchedTask.s });
            else reconcileMatchedTask(matchedTask, wid, item, title, temporal);
            continue;
          }
          if (item.confidence >= 0.85) {
            const tid = id();
            db.prepare(
              "INSERT INTO tasks (id,title,description,source,priority,completed,due_at,scheduled_at,temporal_phrase,temporal_timezone,temporal_inferred,tags,subtasks,manual_edited,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            ).run(
              tid,
              title,
              item.description || "",
              "whiteboard",
              item.priority || "normal",
              item.completed ? 1 : 0,
              temporal.dueAt,
              temporal.scheduledAt,
              temporal.temporalPhrase,
              temporal.timezone,
              temporal.inferred ? 1 : 0,
              "[]",
              "[]",
              0,
              now(),
              now(),
            );
            db.prepare("INSERT INTO source_mappings VALUES (?,?,?,?,?,?)").run(
              id(),
              wid,
              tid,
              scanId,
              now(),
              now(),
            );
            summary.created++;
            if (item.completed) audit("created_completed_from_whiteboard", "task", tid, { scanId, reason: "completed from whiteboard strikethrough/checkmark/done marking" });
          } else
            queueReview("low_confidence", item);
        }
      });
      db.prepare(
        "UPDATE scan_jobs SET status='done',progress='done',summary=?,finished_at=? WHERE id=?",
      ).run(JSON.stringify(summary), now(), scanId);
      progress.set(scanId, "done");
      audit("scan_reconciled", "scan", scanId, { coercedItems, summary });
      queueGoogleSync();
    } catch (e) {
      const diagnostic = JSON.stringify({
        parse_error: String(e),
        provider_response: providerResponse,
        model_response: modelResponse,
      });
      try {
        db.prepare(
          "INSERT INTO scan_results (id,scan_id,raw_json,validated_json,coerced_items,created_at) VALUES (?,?,?,?,?,?) ON CONFLICT(scan_id) DO UPDATE SET raw_json=excluded.raw_json,validated_json=excluded.validated_json,coerced_items=excluded.coerced_items",
        ).run(id(), scanId, diagnostic, validatedJson, coercedItems, now());
      } catch (persistError) {
        app.log.error(persistError, "unable to persist failed vision response");
      }
      db.prepare(
        "UPDATE scan_jobs SET status='failed',error=?,progress='done',finished_at=? WHERE id=?",
      ).run(String(e), now(), scanId);
      progress.set(scanId, "done");
    }
  }
  async function captureCameraScan(scanId: string, deviceId: string, settings: CaptureSettings) {
    const started = Date.now();
    const logStep = (step: string, extra: Record<string, unknown> = {}) => app.log.info({ scanId, step, elapsed_ms: Date.now() - started, ...extra }, "camera capture step");
    const destination = path.join(uploadsDir, `${scanId}.jpg`);
    let captured = false;
    try {
      for (let attempt = 0; attempt <= settings.captureRetries; attempt++) {
        const workDir = path.join(uploadsDir, `.capture-${scanId}-${attempt}`);
        try {
          logStep("wake_and_start_p2p", { attempt: attempt + 1 });
          const stream = await adapter.startStream(deviceId, settings.maxStreamDurationSeconds);
          logStep("p2p_stream_opened", { attempt: attempt + 1, codec: stream.metadata.videoCodec, width: stream.metadata.videoWidth, height: stream.metadata.videoHeight, fps: stream.metadata.videoFPS });
          try {
            const decoded = await decodeCandidates(stream, settings, workDir);
            logStep("frames_scored", { attempt: attempt + 1, candidates: decoded.all.length, sharpness: Number(decoded.best.sharpness.toFixed(2)), brightness: Number(decoded.best.brightness.toFixed(2)) });
            fs.copyFileSync(decoded.best.path, destination, fs.constants.COPYFILE_EXCL);
            captured = true;
            logStep("snapshot_saved", { attempt: attempt + 1 });
            break;
          } finally {
            await adapter.stopStream();
            logStep("p2p_stream_stopped", { attempt: attempt + 1 });
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          await adapter.stopStream().catch(() => undefined);
          logStep("capture_attempt_failed", { attempt: attempt + 1, error: message });
          if (attempt === settings.captureRetries) throw error;
          await new Promise((resolve) => setTimeout(resolve, 500 * (attempt + 1)));
        } finally {
          fs.rmSync(workDir, { recursive: true, force: true });
        }
      }
      if (!captured) throw new Error("Camera capture finished without a saved frame");
      progress.set(scanId, "capturing");
      void processScan(scanId, destination);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      fs.rmSync(destination, { force: true });
      db.prepare("UPDATE scan_jobs SET status='failed',error=?,progress='done',finished_at=? WHERE id=?").run(message, now(), scanId);
      progress.set(scanId, "done");
      logStep("capture_failed", { error: message });
    } finally {
      // The adapter call is idempotent and ensures cleanup after start/decode failures too.
      await adapter.stopStream().catch(() => undefined);
      captureLock.release();
    }
  }
  async function captureCalibrationFrame(deviceId: string, settings: CaptureSettings) {
    const frameId = id();
    const destination = path.join(uploadsDir, `calibration-${frameId}.jpg`);
    try {
      for (let attempt = 0; attempt <= settings.captureRetries; attempt++) {
        const workDir = path.join(uploadsDir, `.calibration-${frameId}-${attempt}`);
        try {
          const stream = await adapter.startStream(deviceId, settings.maxStreamDurationSeconds);
          try {
            const decoded = await decodeCandidates(stream, settings, workDir);
            fs.copyFileSync(decoded.best.path, destination, fs.constants.COPYFILE_EXCL);
            break;
          } finally {
            await adapter.stopStream();
          }
        } catch (error) {
          await adapter.stopStream().catch(() => undefined);
          if (attempt === settings.captureRetries) throw error;
          await new Promise((resolve) => setTimeout(resolve, 500 * (attempt + 1)));
        } finally {
          fs.rmSync(workDir, { recursive: true, force: true });
        }
      }
      if (!fs.existsSync(destination)) throw new Error("Camera capture finished without a saved frame");
      db.prepare("INSERT INTO calibration_frames (id,path,source,created_at) VALUES (?,?,?,?)").run(frameId, destination, "camera", now());
      return { id: frameId, imageUrl: `/api/v1/camera/frame/${frameId}` };
    } catch (error) {
      fs.rmSync(destination, { force: true });
      throw error;
    } finally {
      // Battery cameras must never be left streaming, including decoder failures.
      await adapter.stopStream().catch(() => undefined);
    }
  }
  async function grabCalibrationFrame() {
    const configured = credentialConfigured("eufy");
    const selected = (db.prepare("SELECT device_id FROM camera_connections WHERE id='eufy'").get() as any)?.device_id;
    if (!configured) throw new Error("not_configured");
    if (!selected) throw new Error("camera_not_selected");
    if (!captureLock.acquire()) { const error = new Error("capture_in_progress"); (error as Error & { statusCode?: number }).statusCode = 409; throw error; }
    try {
      const settings = captureSettings(); enforceCaptureLimits(settings);
      await ensureSavedCameraConnected(selected);
      return await captureCalibrationFrame(selected, settings);
    } finally {
      captureLock.release();
    }
  }
  async function startCameraCapture() {
    const configured = credentialConfigured("eufy");
    const selected = (db.prepare("SELECT device_id FROM camera_connections WHERE id='eufy'").get() as any)?.device_id;
    if (!configured) throw new Error("not_configured");
    if (!selected) throw new Error("camera_not_selected");
    if (!captureLock.acquire()) { const error = new Error("capture_in_progress"); (error as Error & { statusCode?: number }).statusCode = 409; throw error; }
    try {
      const settings = captureSettings(); enforceCaptureLimits(settings);
      await ensureSavedCameraConnected(selected);
      const scanId = id();
      db.prepare("INSERT INTO scan_jobs (id,source,status,progress,started_at,created_at) VALUES (?, 'camera','running','waking',?,?)").run(scanId, now(), now());
      progress.set(scanId, "waking");
      void captureCameraScan(scanId, selected, settings);
      return scanId;
    } catch (error) { captureLock.release(); throw error; }
  }
  app.post(
    "/api/v1/scans",
    { preHandler: [auth, csrf] },
    async (req: any, reply) => {
      const file = await req.file();
      if (!file)
        return reply
          .code(400)
          .send({ error: "multipart image field required" });
      if (!file.mimetype.startsWith("image/"))
        return reply.code(400).send({ error: "image required" });
      const scanId = id(),
        ext = path.extname(file.filename || "upload.jpg") || ".jpg",
        dest = path.join(uploadsDir, scanId + ext);
      await new Promise<void>((ok, bad) => {
        const o = fs.createWriteStream(dest);
        file.file.pipe(o).on("finish", ok).on("error", bad);
      });
      const applyCalibration = String((file.fields as any)?.applyCalibration?.value || "true") !== "false";
      db.prepare(
        "INSERT INTO scan_jobs (id,source,status,progress,started_at,created_at,calibration_requested) VALUES (?, 'upload','running','capturing',?,?,?)",
      ).run(scanId, now(), now(), applyCalibration ? 1 : 0);
      progress.set(scanId, "capturing");
      void processScan(scanId, dest);
      audit("scan_upload", "scan", scanId);
      return reply
        .code(202)
        .send({ scan: { id: scanId, source: "upload", status: "running" } });
    },
  );
  app.get("/api/v1/scans", { preHandler: auth }, async () => ({
    scans: db.prepare(`SELECT s.*, r.coerced_items,
      (SELECT count(*) FROM whiteboard_items w WHERE w.scan_id=s.id) AS item_count,
      EXISTS(SELECT 1 FROM camera_snapshots cs WHERE cs.scan_id=s.id) AS has_snapshot
      FROM scan_jobs s LEFT JOIN scan_results r ON r.scan_id=s.id
      ORDER BY s.created_at DESC LIMIT 100`).all(),
  }));
  app.get(
    "/api/v1/scans/:id",
    { preHandler: auth },
    async (req: any, reply) => {
      const s = db
        .prepare(
          "SELECT scan_jobs.*,scan_results.coerced_items FROM scan_jobs LEFT JOIN scan_results ON scan_results.scan_id=scan_jobs.id WHERE scan_jobs.id=?",
        )
        .get(req.params.id) as any;
      if (!s) return reply.code(404).send({ error: "not found" });
      const items = (db.prepare("SELECT * FROM whiteboard_items WHERE scan_id=? ORDER BY created_at,id").all(req.params.id) as any[]).map((item) => ({
        ...item,
        inferred: !!item.temporal_inferred,
        ambiguities: JSON.parse(item.ambiguities || "[]"),
      }));
      const snapshot = db.prepare("SELECT calibration_applied,calibration_quad,quality FROM camera_snapshots WHERE scan_id=? ORDER BY created_at DESC LIMIT 1").get(req.params.id) as any;
      return { ...s, summary: JSON.parse(s.summary || "{}"), items, calibration: snapshot ? { applied: !!snapshot.calibration_applied, quad: snapshot.calibration_quad ? JSON.parse(snapshot.calibration_quad) : null, quality: JSON.parse(snapshot.quality) } : null };
    },
  );
  app.get(
    "/api/v1/scans/:id/progress",
    { preHandler: auth },
    async (req: any, reply) => {
      reply.raw.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      let last = "";
      const timer = setInterval(() => {
        const p =
          progress.get(req.params.id) ||
          (
            db
              .prepare("SELECT progress FROM scan_jobs WHERE id=?")
              .get(req.params.id) as any
          )?.progress ||
          "unknown";
        if (p !== last) {
          reply.raw.write(
            `event: progress\ndata: ${JSON.stringify({ stage: p })}\n\n`,
          );
          last = p;
        }
        if (p === "done") {
          clearInterval(timer);
          reply.raw.end();
        }
      }, 400);
      req.raw.on("close", () => clearInterval(timer));
    },
  );
  app.post("/api/v1/camera/capture", { preHandler: [auth, csrf] }, async (_req: any, reply) => {
    try {
      const scanId = await startCameraCapture();
      audit("camera_capture", "scan", scanId);
      return reply.code(202).send({ scan: { id: scanId, source: "camera", status: "running" } });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const status = message === "not_configured" || message === "camera_not_selected" || message === "selected_camera_not_available" || message === "capture_in_progress" ? 409 : message.startsWith("capture_rate_limited") || message.startsWith("daily_capture_cap") ? 429 : 502;
      return reply.code(status).send({ error: message });
    }
  });
  app.post("/api/v1/camera/frame", { preHandler: [auth, csrf] }, async (_req: any, reply) => {
    try {
      const frame = await grabCalibrationFrame();
      audit("camera_calibration_frame", "calibration_frame", frame.id);
      return reply.code(201).send({ imageUrl: frame.imageUrl });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const status = message === "not_configured" || message === "camera_not_selected" || message === "selected_camera_not_available" || message === "capture_in_progress" ? 409 : message.startsWith("capture_rate_limited") || message.startsWith("daily_capture_cap") ? 429 : 502;
      return reply.code(status).send({ error: message });
    }
  });
  const imageType = (file: string) => { const ext = path.extname(file).toLowerCase(); return ext === ".png" ? "image/png" : ext === ".webp" ? "image/webp" : "image/jpeg"; };
  app.get("/api/v1/camera/frame/latest", { preHandler: auth }, async (_req: any, reply) => {
    const latest = db.prepare(`SELECT id,created_at FROM calibration_frames WHERE source='camera'
      UNION ALL SELECT cs.scan_id AS id,cs.created_at FROM camera_snapshots cs JOIN scan_jobs sj ON sj.id=cs.scan_id WHERE sj.source='camera'
      ORDER BY created_at DESC LIMIT 1`).get() as any;
    if (!latest) return reply.code(404).send({ error: "no saved camera snapshot" });
    const frame = db.prepare("SELECT id FROM calibration_frames WHERE id=?").get(latest.id) as any;
    return { imageUrl: frame ? `/api/v1/camera/frame/${latest.id}` : `/api/v1/scans/${latest.id}/snapshot`, capturedAt: latest.created_at };
  });
  app.get("/api/v1/camera/frame/:id", { preHandler: auth }, async (req: any, reply) => {
    const frame = db.prepare("SELECT path FROM calibration_frames WHERE id=?").get(req.params.id) as any;
    if (!frame || !fs.existsSync(frame.path)) return reply.code(404).send({ error: "calibration frame not found" });
    return reply.type(imageType(frame.path)).send(fs.createReadStream(frame.path));
  });
  app.post("/api/v1/camera/calibration/image", { preHandler: [auth, csrf] }, async (req: any, reply) => {
    const file = await req.file();
    if (!file || !file.mimetype.startsWith("image/")) return reply.code(400).send({ error: "image required" });
    const frameId = id(); const ext = file.mimetype === "image/png" ? ".png" : file.mimetype === "image/webp" ? ".webp" : ".jpg";
    const destination = path.join(uploadsDir, `calibration-${frameId}${ext}`);
    await new Promise<void>((resolve, reject) => { const out = fs.createWriteStream(destination, { mode: 0o600 }); file.file.pipe(out).on("finish", resolve).on("error", reject); });
    db.prepare("INSERT INTO calibration_frames (id,path,source,created_at) VALUES (?,?,?,?)").run(frameId, destination, "upload", now());
    return reply.code(201).send({ imageUrl: `/api/v1/camera/frame/${frameId}` });
  });
  app.get("/api/v1/camera/status", { preHandler: auth }, async () => cameraStatus());
  app.get("/api/v1/google/status", async () => await googleStatus());
  app.get("/api/v1/google/authorize", { preHandler: auth }, async (req: any, reply) => {
    const config = googleConfig();
    if (!config.configured) return reply.code(409).send({ error: `Google client ID/secret not configured: ${config.missing.join(", ")}`, missing: config.missing });
    if (!encryptionAvailable()) return reply.code(409).send({ error: "CAM_BOARD_ENCRYPTION_KEY is not configured; OAuth tokens cannot be stored." });
    const s = (req as any).session;
    const params = new URLSearchParams({ client_id: config.clientId, redirect_uri: googleRedirectUri, response_type: "code", scope: "https://www.googleapis.com/auth/calendar.events", access_type: "offline", prompt: "consent", state: googleState(s.id) });
    return reply.redirect(`https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`);
  });
  // Suppress Fastify's request URL log here: the callback query contains a short-lived authorization code.
  app.get("/api/v1/google/callback", { logLevel: "silent" }, async (req: any, reply) => {
    const fail = (reason: string) => reply.redirect(`/settings?google=error&reason=${encodeURIComponent(reason)}`);
    const s = session(req);
    const query = req.query as any;
    if (!s || !verifyGoogleState(query?.state, s.id)) return fail("state_mismatch");
    if (query?.error) return fail("authorization_denied");
    if (!query?.code || typeof query.code !== "string") return fail("missing_code");
    try {
      const result = await googleTokenRequest({ grant_type: "authorization_code", code: query.code, redirect_uri: googleRedirectUri });
      if (!result.access_token || !result.refresh_token) throw new Error("Google did not return a refresh token; reconnect and approve consent");
      const idToken = result.id_token ? String(result.id_token) : undefined;
      const tokens: GoogleTokens = { access_token: String(result.access_token), refresh_token: String(result.refresh_token), expiry: new Date(Date.now() + Math.max(1, Number(result.expires_in || 3600)) * 1000).toISOString(), scope: result.scope ? String(result.scope) : undefined, id_token: idToken, account_email: await googleAccountEmail(String(result.access_token), idToken) };
      storeCredential("google_calendar_tokens", tokens);
      saveGoogleStatus(null, null);
      audit("connect", "google_calendar", undefined);
      return reply.redirect("/settings?google=connected");
    } catch (error) {
      const message = error instanceof Error ? error.message : "token_exchange_failed";
      saveGoogleStatus(message);
      return fail("token_exchange_failed");
    }
  });
  app.post("/api/v1/google/disconnect", { preHandler: [auth, csrf] }, async () => {
    db.prepare("DELETE FROM encrypted_credentials WHERE kind='google_calendar_tokens'").run();
    db.prepare("DELETE FROM google_oauth_states").run();
    saveGoogleStatus(null, null);
    audit("disconnect", "google_calendar", undefined);
    return { ok: true };
  });
  app.post("/api/v1/google/sync", { preHandler: [auth, csrf] }, async (_req: any, reply) => {
    try { return { ok: true, ...(await syncGoogleCalendar()) }; }
    catch (error) { return reply.code(502).send({ error: error instanceof Error ? error.message : "Google Calendar sync failed" }); }
  });
  app.post("/api/v1/camera/reconnect", { preHandler: [auth, csrf] }, async (_req: any, reply) => {
    try { return await reconnectSavedCamera(true); }
    catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return reply.code(message === "not_configured" ? 409 : 502).send({ error: message, status: "error" });
    }
  });
  app.get("/api/v1/dashboard", { preHandler: auth }, async () => {
    const general = setting("general", { appName: "Cam Board", timezone: "Asia/Kolkata", theme: "system", defaultEventDuration: 30 });
    const today = dayBounds(general.timezone || "Asia/Kolkata");
    const googleSchedule = await pullGoogleEvents({ from: new Date(), to: new Date(Date.now() + 7 * 24 * 60 * 60_000) });
    return {
    counts: {
      pending: (
        db
          .prepare(
            "SELECT count(*) c FROM tasks WHERE deleted_at IS NULL AND completed=0",
          )
          .get() as any
      ).c,
      completed: (
        db
          .prepare(
            "SELECT count(*) c FROM tasks WHERE deleted_at IS NULL AND completed=1",
          )
          .get() as any
      ).c,
      overdue: (
        db
          .prepare(
            "SELECT count(*) c FROM tasks WHERE deleted_at IS NULL AND completed=0 AND due_at < ?",
          )
          .get(now()) as any
      ).c,
      review: (
        db
          .prepare("SELECT count(*) c FROM review_queue WHERE status='pending'")
          .get() as any
      ).c,
    },
    camera: await cameraStatus(),
    lastScan: db
      .prepare("SELECT * FROM scan_jobs ORDER BY created_at DESC LIMIT 1")
      .get(),
    nextEvent: db
      .prepare("SELECT * FROM calendar_events WHERE start_at>=? ORDER BY start_at LIMIT 1")
      .get(now()),
    nextScheduledScan: (db.prepare("SELECT next_run_at FROM automation_schedule WHERE id='default'").get() as any)?.next_run_at || null,
    today: db.prepare("SELECT * FROM tasks WHERE deleted_at IS NULL AND completed=0 AND due_at>=? AND due_at<? ORDER BY due_at").all(today.start, today.end).map(taskOut),
    googleSchedule,
  };
  });
  app.get("/api/v1/calendar/events", { preHandler: auth }, async (req: any, reply) => {
    const parseBound = (value: unknown, name: string, end = false) => {
      if (value === undefined) return null;
      if (typeof value !== "string" || !value) throw new Error(`${name} must be an ISO date or datetime`);
      const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(value);
      const parsed = new Date(dateOnly ? `${value}T00:00:00.000Z` : value);
      if (!Number.isFinite(parsed.getTime())) throw new Error(`${name} must be an ISO date or datetime`);
      if (dateOnly && end) parsed.setUTCDate(parsed.getUTCDate() + 1); // date-only "to" is inclusive
      return parsed;
    };
    let from: Date | null;
    let to: Date | null;
    try { from = parseBound(req.query?.from, "from"); to = parseBound(req.query?.to, "to", true); }
    catch (error) { return reply.code(400).send({ error: error instanceof Error ? error.message : "invalid date range" }); }
    const defaults = defaultGooglePullRange();
    const range = { from: from || defaults.from, to: to || defaults.to };
    if (range.from >= range.to) return reply.code(400).send({ error: "from must be before to" });
    const google = await pullGoogleEvents(range);
    const googleEventIds = new Set(google.events.map((event: any) => event.google_event_id));
    const mappedLocalIds = new Set((db.prepare("SELECT entity_id,google_event_id FROM google_event_mappings WHERE entity_type='calendar_event'").all() as any[])
      .filter((mapping) => googleEventIds.has(mapping.google_event_id)).map((mapping) => mapping.entity_id));
    const localEvents = (db.prepare("SELECT * FROM calendar_events WHERE start_at<? AND end_at>=?").all(range.to.toISOString(), range.from.toISOString()) as any[])
      .filter((event) => !mappedLocalIds.has(event.id))
      .map((event) => ({ ...event, inferred: !!event.temporal_inferred, source: "local" as const }));
    return { events: [...localEvents, ...google.events], error: google.error };
  });
  app.post(
    "/api/v1/calendar/events",
    { preHandler: [auth, csrf] },
    async (req: any, reply) => {
      const b = req.body as any;
      if (!b?.title || !b.startAt || !b.endAt)
        return reply
          .code(400)
          .send({ error: "title, startAt, endAt required" });
      const eid = id();
      db.prepare(
        "INSERT INTO calendar_events (id,title,description,start_at,end_at,all_day,category_id,rrule,task_id,temporal_phrase,temporal_timezone,temporal_inferred,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
      ).run(
        eid,
        b.title,
        b.description || "",
        b.startAt,
        b.endAt,
        b.allDay ? 1 : 0,
        b.categoryId || null,
        b.rrule || null,
        b.taskId || null,
        null,
        null,
        0,
        now(),
        now(),
      );
      queueGoogleSync();
      return reply.code(201).send({ id: eid });
    },
  );
  app.patch(
    "/api/v1/calendar/events/:id",
    { preHandler: [auth, csrf] },
    async (req: any) => {
      const b = req.body as any;
      db.prepare(
        "UPDATE calendar_events SET start_at=?,end_at=?,all_day=?,updated_at=? WHERE id=?",
      ).run(b.startAt, b.endAt, b.allDay ? 1 : 0, now(), req.params.id);
      queueGoogleSync();
      return { ok: true };
    },
  );
  app.get("/api/v1/calendar.ics", { preHandler: auth }, async (_q, reply) => {
    const events = db.prepare("SELECT * FROM calendar_events").all() as any[];
    const esc = (x: string) =>
      x.replace(/[\\,;]/g, "\\$&").replace(/\n/g, "\\n");
    const body = [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "PRODID:-//Cam Board//EN",
      ...events.flatMap((e) => [
        "BEGIN:VEVENT",
        `UID:${e.id}`,
        `DTSTART:${e.start_at.replace(/[-:]/g, "").replace(".000", "")}`,
        `DTEND:${e.end_at.replace(/[-:]/g, "").replace(".000", "")}`,
        `SUMMARY:${esc(e.title)}`,
        "END:VEVENT",
      ]),
      "END:VCALENDAR",
    ].join("\r\n");
    return reply.type("text/calendar").send(body);
  });
  app.get("/api/v1/review", { preHandler: auth }, async () => ({
    items: (db.prepare("SELECT * FROM review_queue WHERE status='pending' ORDER BY created_at DESC").all() as any[]).map((row) => {
      let payload: any = {};
      try { payload = JSON.parse(row.payload); } catch { /* malformed legacy payload stays inspectable */ }
      const task = payload.taskId ? db.prepare("SELECT id,title FROM tasks WHERE id=?").get(payload.taskId) : null;
      return { ...row, payload, matchedTask: task || null, similarity: payload.similarity ?? null };
    }),
  }));
  app.post("/api/v1/review/:id/:action", { preHandler: [auth, csrf] }, async (req: any, reply) => {
    const action = req.params.action;
    if (action !== "approve" && action !== "reject") return reply.code(400).send({ error: "action must be approve or reject" });
    const row = db.prepare("SELECT * FROM review_queue WHERE id=? AND status='pending'").get(req.params.id) as any;
    if (!row) return reply.code(404).send({ error: "pending review item not found" });
    let payload: any = {};
    try { payload = JSON.parse(row.payload); } catch { return reply.code(400).send({ error: "review item payload is invalid" }); }
    if (action === "approve") {
      const item = payload.item || payload;
      if (payload.taskId) {
        const title = item.normalized_title || item.original_text;
        const wb = title && db.prepare("SELECT id FROM whiteboard_items WHERE scan_id=? AND normalized_text=? ORDER BY created_at DESC LIMIT 1").get(row.scan_id, normalize(title)) as any;
        if (wb) db.prepare("INSERT OR IGNORE INTO source_mappings VALUES (?,?,?,?,?,?)").run(id(), wb.id, payload.taskId, row.scan_id, now(), now());
      } else if (item?.item_type === "calendar_event" && payload.temporal?.scheduledAt) {
        const start = payload.temporal.scheduledAt;
        const duration = Number(item.estimated_duration_minutes || 30);
        db.prepare("INSERT INTO calendar_events (id,title,description,start_at,end_at,all_day,category_id,rrule,task_id,temporal_phrase,temporal_timezone,temporal_inferred,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run(
          id(), item.normalized_title || item.original_text, item.description || "", start,
          new Date(Date.parse(start) + duration * 60_000).toISOString(), 0, null, payload.temporal.rrule || null, null,
          payload.temporal.temporalPhrase || null, payload.temporal.timezone || null, payload.temporal.inferred ? 1 : 0, now(), now(),
        );
      } else if (item?.normalized_title || item?.original_text) {
        const tid = id();
        db.prepare("INSERT INTO tasks (id,title,description,source,priority,completed,due_at,scheduled_at,temporal_phrase,temporal_timezone,temporal_inferred,tags,subtasks,manual_edited,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run(
          tid, item.normalized_title || item.original_text, item.description || "", "whiteboard", item.priority || "normal", item.completed ? 1 : 0,
          payload.temporal?.dueAt || null, payload.temporal?.scheduledAt || null, payload.temporal?.temporalPhrase || null,
          payload.temporal?.timezone || null, payload.temporal?.inferred ? 1 : 0, "[]", "[]", 0, now(), now(),
        );
      }
    } else {
      const item = payload.item || payload;
      const title = item?.normalized_title || item?.original_text;
      if (title) addIgnoredSourceItem(title, "review rejected");
    }
    db.prepare("UPDATE review_queue SET status=?,resolved_at=? WHERE id=?").run(action === "approve" ? "approved" : "rejected", now(), row.id);
    audit(action + "_review", "review", row.id);
    return { ok: true };
  });
  app.get("/api/v1/ignored-items", { preHandler: auth }, async () => ({
    items: db.prepare("SELECT id,normalized_text,reason,created_at,expires_at FROM ignored_source_items WHERE expires_at>? ORDER BY created_at DESC").all(now()),
  }));
  app.delete("/api/v1/ignored-items/:id", { preHandler: [auth, csrf] }, async (req: any, reply) => {
    const result = db.prepare("DELETE FROM ignored_source_items WHERE id=?").run(req.params.id);
    if (!result.changes) return reply.code(404).send({ error: "ignored item not found" });
    audit("remove_ignored_item", "ignored_source_item", req.params.id);
    return { ok: true };
  });
  app.delete("/api/v1/ignored-items", { preHandler: [auth, csrf] }, async () => {
    const result = db.prepare("DELETE FROM ignored_source_items").run();
    audit("clear_ignored_items", "ignored_source_item", undefined, { count: result.changes });
    return { ok: true, removed: result.changes };
  });
  app.get("/api/v1/scans/:id/snapshot", { preHandler: auth }, async (req: any, reply) => {
    const snapshot = db.prepare("SELECT path FROM camera_snapshots WHERE scan_id=? ORDER BY created_at DESC LIMIT 1").get(req.params.id) as any;
    if (!snapshot || !fs.existsSync(snapshot.path)) return reply.code(404).send({ error: "snapshot not found" });
    const ext = path.extname(snapshot.path).toLowerCase();
    return reply.type(ext === ".png" ? "image/png" : ext === ".webp" ? "image/webp" : "image/jpeg").send(fs.createReadStream(snapshot.path));
  });
  app.get("/api/v1/scans/:id/snapshot/:kind", { preHandler: auth }, async (req: any, reply) => {
    const snapshot = db.prepare("SELECT path,transformed_path,processed_path,calibration_applied,calibration_quad FROM camera_snapshots WHERE scan_id=? ORDER BY created_at DESC LIMIT 1").get(req.params.id) as any;
    if (!snapshot) return reply.code(404).send({ error: "snapshot not found" });
    const kind = String(req.params.kind);
    const file = kind === "original" ? snapshot.path : kind === "transformed" ? snapshot.transformed_path : kind === "processed" ? snapshot.processed_path : null;
    if (!file || !fs.existsSync(file)) return reply.code(404).send({ error: `${kind} snapshot not found` });
    const ext = path.extname(file).toLowerCase();
    return reply.header("X-Cam-Board-Calibration", snapshot.calibration_applied ? "applied" : "full-frame").type(ext === ".png" ? "image/png" : ext === ".webp" ? "image/webp" : "image/jpeg").send(fs.createReadStream(file));
  });
  app.get("/api/v1/camera/snapshot/:scanId", { preHandler: auth }, async (req: any, reply) => {
    const snapshot = db.prepare("SELECT path FROM camera_snapshots WHERE scan_id=? ORDER BY created_at DESC LIMIT 1").get(req.params.scanId) as any;
    if (!snapshot || !fs.existsSync(snapshot.path)) return reply.code(404).send({ error: "snapshot not found" });
    return reply.type("image/jpeg").send(fs.createReadStream(snapshot.path));
  });
  app.get("/api/v1/settings", { preHandler: auth }, async () => {
    const general = setting("general", { appName: "Cam Board", timezone: "Asia/Kolkata", theme: "system", defaultEventDuration: 30 });
    const storage = setting("storage", { scanRetentionDays: 90, auditRetentionDays: 365 });
    const reconciliation = setting("reconciliation", { autoReopenFromWhiteboard: false });
    const googleSaved = setting<any>("google_calendar", { clientId: "", calendarId: "primary", pushUndatedTasks: true });
    const google = { ...googleSaved, pushUndatedTasks: googleSaved.pushUndatedTasks !== false };
    const googleConnection = await googleStatus();
    const camera = await cameraStatus();
    const calibration = db.prepare("SELECT quad,settings,updated_at FROM camera_calibration ORDER BY updated_at DESC LIMIT 1").get() as any;
    const automation = db.prepare("SELECT * FROM automation_schedule WHERE id='default'").get() as any;
    return {
      general, storage, reconciliation, google: { ...google, configured: googleConnection.configured, connected: googleConnection.connected, missing: googleConnection.missing, redirectUri: googleConnection.redirectUri, account: googleConnection.account, lastSyncAt: googleConnection.lastSyncAt, lastError: googleConnection.lastError },
      ignoredItems: db.prepare("SELECT id,normalized_text,reason,created_at,expires_at FROM ignored_source_items WHERE expires_at>? ORDER BY created_at DESC").all(now()),
      camera: { ...camera, configured: credentialConfigured("eufy"), encryptionAvailable: encryptionAvailable(), devices: await adapter.listDevices() },
      calibration: calibration ? { quad: JSON.parse(calibration.quad), settings: JSON.parse(calibration.settings), updatedAt: calibration.updated_at } : null,
      ai: { configured: credentialConfigured("ai_provider"), encryptionAvailable: encryptionAvailable(), ...setting("ai_provider", { baseUrl: "", model: "" }) },
      automation: automation ? { ...automation, enabled: !!automation.enabled, weekdays: JSON.parse(automation.weekdays || "[]") } : null,
    };
  });
  app.patch("/api/v1/settings/general", { preHandler: [auth, csrf] }, async (req: any, reply) => {
    const b = req.body as any;
    if (!b?.appName || !b?.timezone || !Number.isFinite(Number(b.defaultEventDuration))) return reply.code(400).send({ error: "app name, timezone and default duration are required" });
    try { new Intl.DateTimeFormat("en-US", { timeZone: String(b.timezone) }).format(); } catch { return reply.code(400).send({ error: "timezone must be a valid IANA timezone, such as Asia/Kolkata" }); }
    const value = { appName: String(b.appName).slice(0, 100), timezone: String(b.timezone), theme: ["light", "dark", "system"].includes(b.theme) ? b.theme : "system", defaultEventDuration: Math.max(5, Math.min(480, Number(b.defaultEventDuration))) };
    saveSetting("general", value);
    audit("update", "settings", "general");
    return { general: value };
  });
  app.patch("/api/v1/settings/storage", { preHandler: [auth, csrf] }, async (req: any, reply) => {
    const b = req.body as any;
    const storage = { scanRetentionDays: Math.max(1, Number(b?.scanRetentionDays || 90)), auditRetentionDays: Math.max(1, Number(b?.auditRetentionDays || 365)) };
    saveSetting("storage", storage);
    return { storage };
  });
  app.patch("/api/v1/settings/reconciliation", { preHandler: [auth, csrf] }, async (req: any) => {
    const reconciliation = { autoReopenFromWhiteboard: (req.body as any)?.autoReopenFromWhiteboard === true };
    saveSetting("reconciliation", reconciliation);
    audit("update", "settings", "reconciliation", reconciliation);
    return { reconciliation };
  });
  app.get("/api/v1/settings/storage/status", { preHandler: auth }, async () => ({
    database: { configured: true, bytes: fs.existsSync(databasePath) ? fs.statSync(databasePath).size : 0 },
    backups: { available: false, reason: "No backup job has written a status record yet." },
  }));
  app.get("/api/v1/tasks/export", { preHandler: auth }, async (_req: any, reply) => {
    const esc = (v: unknown) => `"${String(v ?? "").replaceAll('"', '""')}"`;
    const rows = (db.prepare("SELECT title,description,source,priority,completed,due_at,tags,created_at,updated_at FROM tasks WHERE deleted_at IS NULL ORDER BY created_at DESC").all() as any[]);
    const csv = ["title,description,source,priority,completed,due_at,tags,created_at,updated_at", ...rows.map((r) => [r.title, r.description, r.source, r.priority, !!r.completed, r.due_at, r.tags, r.created_at, r.updated_at].map(esc).join(","))].join("\n");
    return reply.header("Content-Disposition", "attachment; filename=cam-board-tasks.csv").type("text/csv; charset=utf-8").send(csv);
  });
  app.patch("/api/v1/automation", { preHandler: [auth, csrf] }, async (req: any, reply) => {
    const b = req.body as any;
    const interval = Math.max(5, Math.min(1440, Number(b?.intervalMinutes || 30)));
    const weekdays = Array.isArray(b?.weekdays) ? b.weekdays.filter((n: unknown) => Number.isInteger(n) && Number(n) >= 1 && Number(n) <= 7) : [1, 2, 3, 4, 5, 6, 7];
    const whole = (value: unknown, fallback: number, min: number, max: number) => Number.isFinite(Number(value)) ? Math.max(min, Math.min(max, Math.floor(Number(value)))) : fallback;
    const capture = { maxStreamDurationSeconds: whole(b?.maxStreamDurationSeconds, defaultCaptureSettings.maxStreamDurationSeconds, 3, 60), captureTimeoutSeconds: whole(b?.captureTimeoutSeconds, defaultCaptureSettings.captureTimeoutSeconds, 3, 60), candidateFrameCount: whole(b?.candidateFrameCount, defaultCaptureSettings.candidateFrameCount, 1, 12), captureRetries: whole(b?.captureRetries, defaultCaptureSettings.captureRetries, 0, 3), minIntervalSeconds: whole(b?.minIntervalSeconds, defaultCaptureSettings.minIntervalSeconds, 30, 86400), dailyCap: whole(b?.dailyCap, defaultCaptureSettings.dailyCap, 1, 1000) };
    db.prepare("UPDATE automation_schedule SET enabled=?,interval_minutes=?,active_start=?,active_end=?,weekdays=?,timezone=?,next_run_at=?,max_stream_duration_seconds=?,capture_timeout_seconds=?,candidate_frame_count=?,capture_retries=?,min_capture_interval_seconds=?,daily_capture_cap=?,updated_at=? WHERE id='default'").run(
      b?.enabled ? 1 : 0, interval, b?.activeStart || null, b?.activeEnd || null, JSON.stringify(weekdays), b?.timezone || "Asia/Kolkata", b?.enabled ? new Date(Date.now() + interval * 60_000).toISOString() : null, capture.maxStreamDurationSeconds, capture.captureTimeoutSeconds, capture.candidateFrameCount, capture.captureRetries, capture.minIntervalSeconds, capture.dailyCap, now(),
    );
    return { ok: true };
  });
  app.post("/api/v1/automation/scan-now", { preHandler: [auth, csrf] }, async (_req: any, reply) => {
    try { const scanId = await startCameraCapture(); return reply.code(202).send({ scan: { id: scanId, source: "camera", status: "running" } }); }
    catch (error) { const message = error instanceof Error ? error.message : String(error); return reply.code(message.startsWith("capture_rate_limited") || message.startsWith("daily_capture_cap") ? 429 : 409).send({ error: message }); }
  });
  app.put("/api/v1/camera/calibration", { preHandler: [auth, csrf] }, async (req: any, reply) => {
    const b = req.body as any;
    if (!Array.isArray(b?.quad) || b.quad.length !== 4 || !b.quad.every((p: any) => Number.isFinite(p?.x) && Number.isFinite(p?.y) && p.x >= 0 && p.x <= 1 && p.y >= 0 && p.y <= 1)) return reply.code(400).send({ error: "quad must contain four normalized corner points" });
    const updatedAt = now();
    db.prepare("INSERT INTO camera_calibration VALUES (?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET quad=excluded.quad,settings=excluded.settings,updated_at=excluded.updated_at").run("default", JSON.stringify(b.quad), JSON.stringify(b.settings || {}), updatedAt, updatedAt);
    return { ok: true, calibration: { quad: b.quad, settings: b.settings || {}, updatedAt } };
  });
  app.post("/api/v1/camera/connect", { preHandler: [auth, csrf] }, async (req: any, reply) => {
    const b = req.body as any;
    if (!b?.email || !b?.password || !b?.countryCode) return reply.code(400).send({ error: "email, password and country code are required" });
    if (!encryptionAvailable()) return reply.code(409).send({ error: "CAM_BOARD_ENCRYPTION_KEY is not configured; credentials will not be stored." });
    storeCredential("eufy", { email: String(b.email), password: String(b.password), countryCode: String(b.countryCode) });
    const encrypted = db.prepare("SELECT ciphertext,iv,tag FROM encrypted_credentials WHERE kind='eufy'").get() as any;
    try {
      // Deliberately decrypt only here, immediately before handing credentials to the in-memory client.
      const credentials = JSON.parse(decrypt(encrypted));
      await adapter.connect(credentials);
      const status = await adapter.status();
      persistCameraStatus(status);
      if (status.status === "needs_2fa") return reply.code(202).send({ status: status.status, challengeType: status.challengeType });
      if (status.status !== "connected") return reply.code(502).send({ error: status.lastError || "Eufy did not establish a connection", status: status.status });
      return { status: status.status, devices: await adapter.listDevices() };
    } catch (error) {
      const status = await adapter.status();
      persistCameraStatus(status);
      return reply.code(502).send({ error: status.lastError || (error instanceof Error ? error.message : String(error)), status: status.status });
    }
  });
  app.post("/api/v1/camera/challenge", { preHandler: [auth, csrf] }, async (req: any, reply) => {
    const code = String((req.body as any)?.code || "").trim();
    if (!code) return reply.code(400).send({ error: "Eufy verification or CAPTCHA answer is required" });
    if (!adapter.challenge) return reply.code(409).send({ error: "This camera adapter does not support authentication challenges" });
    try {
      await adapter.challenge(code);
      const status = await adapter.status();
      persistCameraStatus(status);
      if (status.status === "needs_2fa") return reply.code(202).send({ status: status.status, challengeType: status.challengeType });
      if (status.status !== "connected") return reply.code(502).send({ error: status.lastError || "Eufy verification failed", status: status.status });
      return { status: status.status, devices: await adapter.listDevices() };
    } catch (error) {
      const status = await adapter.status();
      persistCameraStatus(status);
      return reply.code(502).send({ error: status.lastError || (error instanceof Error ? error.message : String(error)), status: status.status });
    }
  });
  app.post("/api/v1/camera/select-device", { preHandler: [auth, csrf] }, async (req: any, reply) => {
    const serial = String((req.body as any)?.serial || "").trim();
    if (!serial) return reply.code(400).send({ error: "camera serial is required" });
    try { await adapter.selectDevice(serial); persistCameraStatus(await adapter.status()); return { ok: true }; }
    catch (error) { return reply.code(409).send({ error: error instanceof Error ? error.message : String(error) }); }
  });
  app.delete("/api/v1/camera/connect", { preHandler: [auth, csrf] }, async () => {
    await adapter.disconnect();
    db.prepare("DELETE FROM encrypted_credentials WHERE kind='eufy'").run();
    db.prepare("DELETE FROM camera_connections WHERE id='eufy'").run();
    return { ok: true };
  });
  app.put("/api/v1/settings/ai", { preHandler: [auth, csrf] }, async (req: any, reply) => {
    const b = req.body as any;
    if (!b?.baseUrl || !b?.model) return reply.code(400).send({ error: "base URL and model are required" });
    if (b.apiKey && !encryptionAvailable()) return reply.code(409).send({ error: "CAM_BOARD_ENCRYPTION_KEY is not configured; API key will not be stored." });
    saveSetting("ai_provider", { baseUrl: String(b.baseUrl), model: String(b.model) });
    if (b.apiKey) storeCredential("ai_provider", { apiKey: String(b.apiKey) });
    return { configured: credentialConfigured("ai_provider") };
  });
  app.post("/api/v1/settings/ai/test", { preHandler: [auth, csrf] }, async (_req: any, reply) => {
    const ai = setting<any>("ai_provider", { baseUrl: "", model: "" });
    const record = db.prepare("SELECT ciphertext,iv,tag FROM encrypted_credentials WHERE kind='ai_provider'").get() as any;
    if (!ai.baseUrl || !ai.model || !record) return reply.code(400).send({ error: "Save a base URL, model and API key before testing." });
    try {
      const secret = JSON.parse(decrypt(record));
      const response = await fetch(String(ai.baseUrl).replace(/\/$/, "") + "/models", { headers: { Authorization: `Bearer ${secret.apiKey}` }, signal: AbortSignal.timeout(8000) });
      if (!response.ok) return reply.code(502).send({ error: `Provider returned HTTP ${response.status}` });
      return { ok: true };
    } catch { return reply.code(502).send({ error: "Could not reach the AI provider with the saved configuration." }); }
  });
  app.put("/api/v1/settings/google-calendar", { preHandler: [auth, csrf] }, async (req: any, reply) => {
    const b = req.body as any;
    if (!b?.clientId) return reply.code(400).send({ error: "client ID is required" });
    if (b.clientSecret && !encryptionAvailable()) return reply.code(409).send({ error: "CAM_BOARD_ENCRYPTION_KEY is not configured; client secret will not be stored." });
    saveSetting("google_calendar", { clientId: String(b.clientId), calendarId: String(b.calendarId || "primary"), pushUndatedTasks: b.pushUndatedTasks !== false });
    if (b.clientSecret) storeCredential("google_calendar", { clientSecret: String(b.clientSecret) });
    return { ok: true };
  });
  app.patch("/api/v1/settings/google-calendar", { preHandler: [auth, csrf] }, async (req: any, reply) => {
    const b = req.body as any;
    if (typeof b?.pushUndatedTasks !== "boolean") return reply.code(400).send({ error: "pushUndatedTasks must be a boolean" });
    const current = setting<any>("google_calendar", { clientId: "", calendarId: "primary", pushUndatedTasks: true });
    const google = { ...current, pushUndatedTasks: b.pushUndatedTasks };
    saveSetting("google_calendar", google);
    queueGoogleSync();
    return { google: { ...google, pushUndatedTasks: google.pushUndatedTasks !== false } };
  });
  app.post("/api/v1/security/change-password", { preHandler: [auth, csrf] }, async (req: any, reply) => {
    const b = req.body as any;
    if (typeof b?.newPassword !== "string" || b.newPassword.length < 12) return reply.code(400).send({ error: "new password must be at least 12 characters" });
    const user = db.prepare("SELECT * FROM users WHERE id=?").get((req as any).session.user_id) as any;
    if (!user || !(await argon2.verify(user.password_hash, String(b?.currentPassword || "")))) return reply.code(401).send({ error: "current password is incorrect" });
    db.prepare("UPDATE users SET password_hash=?,updated_at=? WHERE id=?").run(await argon2.hash(b.newPassword, { type: argon2.argon2id }), now(), user.id);
    return { ok: true };
  });
  app.post("/api/v1/security/logout-all", { preHandler: [auth, csrf] }, async (req: any, reply) => {
    db.prepare("DELETE FROM sessions WHERE user_id=?").run((req as any).session.user_id);
    reply.clearCookie("cb_session", { path: "/" });
    return { ok: true };
  });
  app.get("/api/v1/security/tokens", { preHandler: auth }, async () => ({ tokens: db.prepare("SELECT id,name,scopes,expires_at,created_at,revoked_at FROM api_tokens ORDER BY created_at DESC").all() }));
  app.post("/api/v1/security/tokens", { preHandler: [auth, csrf] }, async (req: any, reply) => {
    const b = req.body as any;
    if (!b?.name) return reply.code(400).send({ error: "token name is required" });
    const token = "cb_" + crypto.randomBytes(32).toString("base64url");
    const tokenId = id();
    db.prepare("INSERT INTO api_tokens VALUES (?,?,?,?,?,?,?)").run(tokenId, String(b.name).slice(0, 100), crypto.createHash("sha256").update(token).digest("hex"), JSON.stringify(["api"]), null, null, now());
    return reply.code(201).send({ token: { id: tokenId, name: b.name, value: token } });
  });
  app.delete("/api/v1/security/tokens/:id", { preHandler: [auth, csrf] }, async (req: any) => {
    db.prepare("UPDATE api_tokens SET revoked_at=? WHERE id=?").run(now(), req.params.id);
    return { ok: true };
  });
  app.post(
    "/api/v1/settings/credentials",
    { preHandler: [auth, csrf] },
    async (req: any, reply) => {
      const b = req.body as any;
      try {
        if (!b?.kind || typeof b.kind !== "string") return reply.code(400).send({ error: "credential kind is required" });
        storeCredential(b.kind, b?.value || {});
        audit("credential_store", "credential", b.kind);
        return { ok: true };
      } catch (e) {
        return reply.code(400).send({ error: String(e) });
      }
    },
  );
  const scheduler = new Scheduler(db, async () => {
    try { await startCameraCapture(); } catch (error) { app.log.warn({ error: error instanceof Error ? error.message : String(error) }, "scheduled camera capture was not started"); }
  });
  scheduler.start();
  app.addHook("onClose", async () => { scheduler.stop(); await adapter.stopStream().catch(() => undefined); });
  const web = path.resolve(root, "../web/dist");
  if (fs.existsSync(web)) {
    app.register(statik, { root: web, prefix: "/" });
    app.setNotFoundHandler((req, reply) => {
      const requestPath = new URL(req.raw.url || req.url, "http://localhost").pathname;
      const accept = req.headers.accept || "";
      const acceptsHtml = accept.split(",").some((entry) => {
        const [mediaType, ...parameters] = entry.trim().toLowerCase().split(";");
        const quality = parameters.find((parameter) => parameter.trim().startsWith("q="));
        return quality?.trim() !== "q=0" && (mediaType === "text/html" || mediaType === "*/*");
      });
      const looksLikeAsset = requestPath.startsWith("/assets/") || path.posix.extname(requestPath) !== "";

      if ((req.method === "GET" || req.method === "HEAD") && !requestPath.startsWith("/api/") && !looksLikeAsset && acceptsHtml) {
        return reply.type("text/html; charset=utf-8").sendFile("index.html");
      }

      // Keep API 404s compatible with Fastify's default response, which callers depend on.
      if (requestPath.startsWith("/api/")) {
        return reply.code(404).send({ message: `Route ${req.method}:${req.url} not found`, error: "Not Found", statusCode: 404 });
      }
      return reply.code(404).type("text/plain; charset=utf-8").send("Not Found");
    });
  }
  return app;
}
if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const app = createApp();
  const port = Number(process.env.PORT || 8790);
  app.listen({ port, host: process.env.HOST || "127.0.0.1" }).catch((e) => {
    app.log.error(e);
    process.exit(1);
  });
}
