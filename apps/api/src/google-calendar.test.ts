import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { MockAdapter } from "./camera.js";
import { encrypt } from "./lib.js";
import { createApp } from "./server.js";

const apps: { app: ReturnType<typeof createApp>; db: DatabaseSync }[] = [];
const key = "b".repeat(64);
const stamp = () => new Date().toISOString();
function response(body: unknown, status = 200) { return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }); }
function setup(googleFetch: typeof fetch) {
  const db = new DatabaseSync(":memory:");
  const app = createApp({ db, adapter: new MockAdapter(), googleFetch }); apps.push({ app, db });
  const at = stamp();
  db.prepare("INSERT INTO users VALUES (?,?,?,?,?,?)").run("user", "test@example.invalid", "unused", "admin", at, at);
  db.prepare("INSERT INTO sessions VALUES (?,?,?,?,?)").run("session", "user", "csrf", new Date(Date.now() + 60_000).toISOString(), at);
  return { app, db, headers: { cookie: "cb_session=session", "x-csrf-token": "csrf" } };
}
function encrypted(db: DatabaseSync, kind: string, value: unknown) {
  const sealed = encrypt(JSON.stringify(value)); const at = stamp();
  db.prepare("INSERT INTO encrypted_credentials VALUES (?,?,?,?,?,?,?)").run(kind, kind, sealed.ciphertext, sealed.iv, sealed.tag, at, at);
}
afterEach(async () => {
  while (apps.length) { const { app, db } = apps.pop()!; await app.close(); db.close(); }
  delete process.env.GOOGLE_CLIENT_ID; delete process.env.GOOGLE_CLIENT_SECRET; delete process.env.CAM_BOARD_ENCRYPTION_KEY;
});

describe("Google Calendar OAuth and sync", () => {
  it("reports the exact missing environment variable names and redirect URI", async () => {
    const { app } = setup((async () => response({})) as typeof fetch);
    const result = await app.inject({ method: "GET", url: "/api/v1/google/status" }).then((reply) => reply.json());
    expect(result.configured).toBe(false); expect(result.missing).toEqual(["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET"]);
    expect(result.redirectUri).toBe("https://cam-board.sterosoniclabs.com/api/v1/google/callback");
  });

  it("rejects a callback whose signed state is not tied to the session", async () => {
    process.env.CAM_BOARD_ENCRYPTION_KEY = key; process.env.GOOGLE_CLIENT_ID = "id"; process.env.GOOGLE_CLIENT_SECRET = "secret";
    let calls = 0; const { app, headers } = setup((async () => { calls++; return response({}); }) as typeof fetch);
    const result = await app.inject({ method: "GET", url: "/api/v1/google/callback?code=code&state=not-a-state", headers });
    expect(result.statusCode).toBe(302); expect(result.headers.location).toBe("/settings?google=error&reason=state_mismatch"); expect(calls).toBe(0);
  });

  it("refreshes an expired token before calling Google", async () => {
    process.env.CAM_BOARD_ENCRYPTION_KEY = key; process.env.GOOGLE_CLIENT_ID = "id"; process.env.GOOGLE_CLIENT_SECRET = "secret";
    const calls: string[] = [];
    const { app, db, headers } = setup((async (url: string) => { calls.push(url); return url.includes("oauth2.googleapis.com") ? response({ access_token: "fresh", expires_in: 3600 }) : response({ items: [] }); }) as typeof fetch);
    encrypted(db, "google_calendar_tokens", { access_token: "expired", refresh_token: "refresh", expiry: new Date(Date.now() - 1).toISOString() });
    const result = await app.inject({ method: "GET", url: "/api/v1/dashboard", headers });
    expect(result.statusCode).toBe(200); expect(calls[0]).toContain("oauth2.googleapis.com/token"); expect(calls[1]).toContain("www.googleapis.com/calendar/v3");
  });

  it("creates then updates one mapped Google event instead of duplicating it", async () => {
    process.env.CAM_BOARD_ENCRYPTION_KEY = key; process.env.GOOGLE_CLIENT_ID = "id"; process.env.GOOGLE_CLIENT_SECRET = "secret";
    const requests: { url: string; method: string; body?: string }[] = [];
    const { app, db, headers } = setup((async (url: string, init?: RequestInit) => { requests.push({ url, method: init?.method || "GET", body: typeof init?.body === "string" ? init.body : undefined }); return init?.method === "POST" ? response({ id: "google-event-1" }) : response({}); }) as typeof fetch);
    encrypted(db, "google_calendar_tokens", { access_token: "valid", refresh_token: "refresh", expiry: new Date(Date.now() + 3600_000).toISOString() });
    const at = stamp(); db.prepare("INSERT INTO tasks (id,title,description,source,priority,completed,due_at,scheduled_at,tags,subtasks,manual_edited,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)").run("task", "First title", "", "manual", "normal", 0, "2030-01-02T10:00:00.000Z", "2030-01-02T10:00:00.000Z", "[]", "[]", 1, at, at);
    expect((await app.inject({ method: "POST", url: "/api/v1/google/sync", headers })).statusCode).toBe(200);
    db.prepare("UPDATE tasks SET title=?,updated_at=? WHERE id='task'").run("Changed title", stamp());
    expect((await app.inject({ method: "POST", url: "/api/v1/google/sync", headers })).statusCode).toBe(200);
    expect(requests.filter((request) => request.method === "POST")).toHaveLength(1); expect(requests.filter((request) => request.method === "PATCH")).toHaveLength(1);
    expect(JSON.parse(requests.find((request) => request.method === "POST")!.body!).start.dateTime).toBe("2030-01-02T15:30:00+05:30");
    const mapping = db.prepare("SELECT google_event_id FROM google_event_mappings WHERE entity_type='task' AND entity_id='task'").get() as any;
    expect(mapping.google_event_id).toBe("google-event-1"); expect((db.prepare("SELECT count(*) AS count FROM google_event_mappings").get() as any).count).toBe(1);
  });

  it("puts undated tasks on their capture day, then moves the mapped event when due", async () => {
    process.env.CAM_BOARD_ENCRYPTION_KEY = key; process.env.GOOGLE_CLIENT_ID = "id"; process.env.GOOGLE_CLIENT_SECRET = "secret";
    const requests: { url: string; method: string; body?: string }[] = [];
    const { app, db, headers } = setup((async (url: string, init?: RequestInit) => {
      requests.push({ url, method: init?.method || "GET", body: typeof init?.body === "string" ? init.body : undefined });
      return init?.method === "POST" ? response({ id: "undated-google-event" }) : response({});
    }) as typeof fetch);
    encrypted(db, "google_calendar_tokens", { access_token: "valid", refresh_token: "refresh", expiry: new Date(Date.now() + 3600_000).toISOString() });
    // 00:30 on 2 December in Kolkata: it must not be placed on 1 December UTC.
    const createdAt = "2026-12-01T19:00:00.000Z";
    db.prepare("INSERT INTO tasks (id,title,description,source,priority,completed,due_at,scheduled_at,tags,subtasks,manual_edited,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)")
      .run("undated", "Capture day task", "", "manual", "normal", 0, null, null, "[]", "[]", 1, createdAt, createdAt);

    const first = (await app.inject({ method: "POST", url: "/api/v1/google/sync", headers })).json() as any;
    const firstPayload = JSON.parse(requests.find((request) => request.method === "POST")!.body!);
    expect(first).toMatchObject({ created: 1, updated: 0 });
    expect(firstPayload).toMatchObject({ summary: "[Cam Board] Capture day task", start: { date: "2026-12-02" }, end: { date: "2026-12-03" } });
    expect(firstPayload.description).toContain("Captured on: 2026-12-02");

    const second = (await app.inject({ method: "POST", url: "/api/v1/google/sync", headers })).json() as any;
    expect(second).toMatchObject({ created: 0, updated: 0, unchanged: 1 });
    expect(requests.filter((request) => request.method === "POST")).toHaveLength(1);

    db.prepare("UPDATE tasks SET due_at=?,updated_at=? WHERE id='undated'").run("2026-12-10T08:00:00.000Z", stamp());
    const moved = (await app.inject({ method: "POST", url: "/api/v1/google/sync", headers })).json() as any;
    const patch = JSON.parse(requests.find((request) => request.method === "PATCH")!.body!);
    expect(moved).toMatchObject({ created: 0, updated: 1 });
    expect(patch).toMatchObject({ summary: "Capture day task", start: { date: "2026-12-10" }, end: { date: "2026-12-11" } });
    expect((db.prepare("SELECT google_event_id FROM google_event_mappings WHERE entity_type='task' AND entity_id='undated'").get() as any).google_event_id).toBe("undated-google-event");
  });

  it("removes undated mappings when the persisted setting is disabled", async () => {
    process.env.CAM_BOARD_ENCRYPTION_KEY = key; process.env.GOOGLE_CLIENT_ID = "id"; process.env.GOOGLE_CLIENT_SECRET = "secret";
    const requests: { method: string }[] = [];
    const { app, db, headers } = setup((async (_url: string, init?: RequestInit) => { requests.push({ method: init?.method || "GET" }); return init?.method === "POST" ? response({ id: "event" }) : response({}); }) as typeof fetch);
    encrypted(db, "google_calendar_tokens", { access_token: "valid", refresh_token: "refresh", expiry: new Date(Date.now() + 3600_000).toISOString() });
    const at = "2026-12-02T00:00:00.000Z";
    db.prepare("INSERT INTO tasks (id,title,description,source,priority,completed,due_at,scheduled_at,tags,subtasks,manual_edited,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)").run("undated", "Toggle task", "", "manual", "normal", 0, null, null, "[]", "[]", 1, at, at);
    expect((await app.inject({ method: "POST", url: "/api/v1/google/sync", headers })).json()).toMatchObject({ created: 1 });
    db.prepare("INSERT INTO app_settings (key,value,updated_at) VALUES ('google_calendar',?,?)").run(JSON.stringify({ pushUndatedTasks: false }), stamp());
    expect((await app.inject({ method: "POST", url: "/api/v1/google/sync", headers })).json()).toMatchObject({ deleted: 1, created: 0 });
    expect(requests.filter((request) => request.method === "DELETE")).toHaveLength(1);
    expect((db.prepare("SELECT count(*) AS count FROM google_event_mappings").get() as any).count).toBe(0);
  });

  it("merges Google events into the calendar range and suppresses mapped local duplicates", async () => {
    process.env.CAM_BOARD_ENCRYPTION_KEY = key; process.env.GOOGLE_CLIENT_ID = "id"; process.env.GOOGLE_CLIENT_SECRET = "secret";
    const { app, db, headers } = setup((async (url: string) => {
      expect(url).toContain("timeMin=2026-12-01T00%3A00%3A00.000Z");
      expect(url).toContain("timeMax=2027-02-01T00%3A00%3A00.000Z");
      return response({ items: [
        { id: "google-local", summary: "Cam Board event", organizer: { self: true, email: "owner@example.invalid" }, start: { dateTime: "2026-12-20T04:00:00Z" }, end: { dateTime: "2026-12-20T04:30:00Z" } },
        { id: "verify", summary: "Verify google event", start: { date: "2026-12-20" }, end: { date: "2026-12-21" } },
        { id: "bus", summary: "Bus to Visakhapatnam", start: { dateTime: "2026-12-27T14:45:00Z" }, end: { dateTime: "2026-12-27T15:15:00Z" } },
      ] });
    }) as typeof fetch);
    encrypted(db, "google_calendar_tokens", { access_token: "valid", refresh_token: "refresh", expiry: new Date(Date.now() + 3600_000).toISOString() });
    const at = stamp();
    const insert = db.prepare("INSERT INTO calendar_events (id,title,description,start_at,end_at,all_day,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)");
    insert.run("local-mapped", "Cam Board event", "", "2026-12-20T04:00:00Z", "2026-12-20T04:30:00Z", 0, at, at);
    insert.run("local-only", "Local only", "", "2026-12-22T04:00:00Z", "2026-12-22T04:30:00Z", 0, at, at);
    db.prepare("INSERT INTO google_event_mappings (id,entity_type,entity_id,google_event_id,fingerprint,created_at,updated_at) VALUES (?,?,?,?,?,?,?)").run("mapping", "calendar_event", "local-mapped", "google-local", "fingerprint", at, at);
    const reply = await app.inject({ method: "GET", url: "/api/v1/calendar/events?from=2026-12-01&to=2027-01-31", headers });
    expect(reply.statusCode).toBe(200);
    const result = reply.json() as any;
    expect(result.error).toBeNull();
    expect(result.events.map((event: any) => `${event.source}:${event.title}`).sort()).toEqual([
      "google:Bus to Visakhapatnam", "google:Cam Board event", "google:Verify google event", "local:Local only",
    ]);
    expect(result.events.find((event: any) => event.title === "Verify google event").all_day).toBe(true);
    expect(result.events.find((event: any) => event.title === "Verify google event").start_at).toBe("2026-12-20");
    expect(result.events.find((event: any) => event.title === "Cam Board event").start_at).toBe("2026-12-20T09:30:00+05:30");
    expect(result.events.find((event: any) => event.title === "Bus to Visakhapatnam").start_at).toBe("2026-12-27T20:15:00+05:30");
    const status = await app.inject({ method: "GET", url: "/api/v1/google/status" }).then((reply) => reply.json());
    expect(status.account).toBe("owner@example.invalid");
  });

  it("returns local events and a non-fatal error when the Google pull fails", async () => {
    process.env.CAM_BOARD_ENCRYPTION_KEY = key; process.env.GOOGLE_CLIENT_ID = "id"; process.env.GOOGLE_CLIENT_SECRET = "secret";
    const { app, db, headers } = setup((async () => response({}, 502)) as typeof fetch);
    encrypted(db, "google_calendar_tokens", { access_token: "valid", refresh_token: "refresh", expiry: new Date(Date.now() + 3600_000).toISOString() });
    const at = stamp(); db.prepare("INSERT INTO calendar_events (id,title,description,start_at,end_at,all_day,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)").run("local", "Local only", "", "2026-12-20T04:00:00Z", "2026-12-20T04:30:00Z", 0, at, at);
    const result = (await app.inject({ method: "GET", url: "/api/v1/calendar/events?from=2026-12-01&to=2027-01-31", headers })).json() as any;
    expect(result.events).toHaveLength(1); expect(result.events[0].source).toBe("local"); expect(result.error).toBe("Google Calendar pull returned HTTP 502");
  });

  it("disconnect removes the encrypted OAuth credential", async () => {
    process.env.CAM_BOARD_ENCRYPTION_KEY = key; const { app, db, headers } = setup((async () => response({})) as typeof fetch);
    encrypted(db, "google_calendar_tokens", { access_token: "access", refresh_token: "refresh", expiry: new Date().toISOString() });
    expect((await app.inject({ method: "POST", url: "/api/v1/google/disconnect", headers })).statusCode).toBe(200);
    expect(db.prepare("SELECT 1 FROM encrypted_credentials WHERE kind='google_calendar_tokens'").get()).toBeUndefined();
  });
});
