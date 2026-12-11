import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "./server.js";

const apps: { app: ReturnType<typeof createApp>; db: DatabaseSync }[] = [];
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function multipartImage() {
  const boundary = "----cam-board-test";
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="applyCalibration"\r\n\r\ntrue\r\n`),
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="image"; filename="board.jpg"\r\nContent-Type: image/jpeg\r\n\r\n`),
    Buffer.from("not-a-real-jpeg-the-vision-provider-is-mocked"),
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  return { body, contentType: `multipart/form-data; boundary=${boundary}` };
}

describe("upload reconciliation of completed whiteboard tasks", () => {
  const previous = { base: process.env.VISION_BASE_URL, key: process.env.VISION_API_KEY, model: process.env.VISION_MODEL, fetch: globalThis.fetch };
  afterEach(async () => {
    while (apps.length) { const { app, db } = apps.pop()!; await app.close(); db.close(); }
    for (const [key, value] of Object.entries({ VISION_BASE_URL: previous.base, VISION_API_KEY: previous.key, VISION_MODEL: previous.model })) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    globalThis.fetch = previous.fetch;
  });

  it("marks the existing matching task completed, without a duplicate, and records the strikethrough reason", async () => {
    process.env.VISION_BASE_URL = "https://vision.test/v1"; process.env.VISION_API_KEY = "test"; process.env.VISION_MODEL = "test";
    globalThis.fetch = (async () => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ image_quality: { score: 1, issues: [] }, detected_items: [{ original_text: "Call client (struck through)", normalized_title: "Call client", description: "", item_type: "task", explicit_date_time: null, due: null, estimated_duration_minutes: null, priority: "normal", completed: true, confidence: 0.99, bbox: null, ambiguities: [], suggested_actions: [] }] }) } }] }), { status: 200 })) as typeof fetch;
    const db = new DatabaseSync(":memory:"); const app = createApp({ db }); apps.push({ app, db });
    const stamp = new Date().toISOString();
    db.prepare("INSERT INTO users VALUES (?,?,?,?,?,?)").run("user", "test@example.invalid", "unused", "admin", stamp, stamp);
    db.prepare("INSERT INTO sessions VALUES (?,?,?,?,?)").run("session", "user", "csrf", new Date(Date.now() + 60_000).toISOString(), stamp);
    db.prepare("INSERT INTO tasks (id,title,description,source,priority,completed,tags,subtasks,manual_edited,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)").run("task-call-client", "Call client", "", "manual", "normal", 0, "[]", "[]", 1, stamp, stamp);
    // A rejected/ignored title must still be reconciled when it is struck through.
    db.prepare("INSERT INTO ignored_source_items (id,normalized_text,reason,created_at,expires_at) VALUES (?,?,?,?,?)").run("ignored-call-client", "call client", "review rejected", stamp, new Date(Date.now() + 86_400_000).toISOString());
    db.prepare("INSERT INTO camera_calibration VALUES (?,?,?,?,?)").run("default", JSON.stringify([{ x: .1, y: .1 }, { x: .9, y: .1 }, { x: .9, y: .9 }, { x: .1, y: .9 }]), "{}", stamp, stamp);
    const upload = multipartImage();
    const response = await app.inject({ method: "POST", url: "/api/v1/scans", headers: { cookie: "cb_session=session", "x-csrf-token": "csrf", "content-type": upload.contentType }, payload: upload.body });
    expect(response.statusCode).toBe(202); expect(response.json().scan.source).toBe("upload");
    const scanId = response.json().scan.id;
    for (let i = 0; i < 100; i++) { if ((db.prepare("SELECT status FROM scan_jobs WHERE id=?").get(scanId) as any)?.status === "done") break; await wait(25); }
    const tasks = await app.inject({ method: "GET", url: "/api/v1/tasks", headers: { cookie: "cb_session=session" } });
    const detail = await app.inject({ method: "GET", url: `/api/v1/scans/${scanId}`, headers: { cookie: "cb_session=session" } });
    expect(tasks.json().tasks).toMatchObject([{ id: "task-call-client", title: "Call client", completed: true }]);
    expect(tasks.json().tasks).toHaveLength(1);
    expect(detail.json()).toMatchObject({ source: "upload", status: "done", summary: { detected: 1, created: 0, completed: 1, ignored: 0, sentToReview: 0 }, calibration: { applied: true } });
    expect((db.prepare("SELECT kind,after_json FROM task_revisions WHERE task_id='task-call-client'").get() as any)).toMatchObject({ kind: "completed_from_whiteboard" });
    expect((db.prepare("SELECT payload FROM audit_logs WHERE action='completed_from_whiteboard' AND entity_id='task-call-client'").get() as any).payload).toContain("completed from whiteboard strikethrough");
    const ignored = await app.inject({ method: "GET", url: "/api/v1/ignored-items", headers: { cookie: "cb_session=session" } });
    expect(ignored.json().items).toMatchObject([{ id: "ignored-call-client", normalized_text: "call client" }]);
    expect((await app.inject({ method: "DELETE", url: "/api/v1/ignored-items/ignored-call-client", headers: { cookie: "cb_session=session", "x-csrf-token": "csrf" } })).statusCode).toBe(200);
  });
});
