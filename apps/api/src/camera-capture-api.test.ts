import { DatabaseSync } from "node:sqlite";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "./server.js";
import type { CameraAdapter, CameraCredentials, CameraDevice, CameraStatus, CameraStream } from "./camera.js";

class TestAdapter implements CameraAdapter {
  stopped = 0;
  mode: "unknown-codec" | "never" = "unknown-codec";
  private source?: Readable;
  async connect(_credentials: CameraCredentials) {}
  async listDevices(): Promise<CameraDevice[]> { return [{ serial: "T8124-test", name: "SoloCam", model: "T8124", battery: 90 }]; }
  async selectDevice() {}
  async status(): Promise<CameraStatus> { return { status: "connected", deviceId: "T8124-test", battery: 90, streaming: this.stopped === 0 }; }
  async startStream(): Promise<CameraStream> {
    if (this.mode === "never") { this.source = new Readable({ read() {} }); return { video: this.source, metadata: { videoCodec: 0, videoFPS: 5, videoWidth: 320, videoHeight: 180, audioCodec: 0 } }; }
    return { video: Readable.from([]), metadata: { videoCodec: -1, videoFPS: 0, videoWidth: 0, videoHeight: 0, audioCodec: 0 } };
  }
  async stopStream() { this.stopped++; this.source?.destroy(); }
  async disconnect() {}
  capabilities() { return ["test"]; }
}

const apps: { app: ReturnType<typeof createApp>; db: DatabaseSync }[] = [];
afterEach(async () => { while (apps.length) { const { app, db } = apps.pop()!; await app.close(); await new Promise((resolve) => setTimeout(resolve, 100)); db.close(); } });
function setup(adapter = new TestAdapter()) {
  const db = new DatabaseSync(":memory:"); const app = createApp({ db, adapter }); apps.push({ app, db });
  const stamp = new Date().toISOString();
  db.prepare("INSERT INTO users VALUES (?,?,?,?,?,?)").run("user", "test@example.invalid", "unused", "admin", stamp, stamp);
  db.prepare("INSERT INTO sessions VALUES (?,?,?,?,?)").run("session", "user", "csrf", new Date(Date.now() + 60_000).toISOString(), stamp);
  db.prepare("INSERT INTO encrypted_credentials VALUES (?,?,?,?,?,?,?)").run("credential", "eufy", "unused", "unused", "unused", stamp, stamp);
  db.prepare("INSERT INTO camera_connections VALUES (?,?,?,?,?,?,?)").run("eufy", "eufy", "connected", "T8124-test", null, stamp, stamp);
  return { app, db, adapter, headers: { cookie: "cb_session=session", "x-csrf-token": "csrf" } };
}
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("camera capture API cleanup and limits", () => {
  it("stops the stream and marks the scan failed when decoding throws", async () => {
    const { app, db, adapter, headers } = setup();
    db.prepare("UPDATE automation_schedule SET capture_retries=0").run();
    const response = await app.inject({ method: "POST", url: "/api/v1/camera/capture", headers });
    expect(response.statusCode).toBe(202);
    await wait(40);
    expect(adapter.stopped).toBeGreaterThan(0);
    expect((db.prepare("SELECT status FROM scan_jobs WHERE id=?").get(response.json().scan.id) as any).status).toBe("failed");
  });

  it("holds the global lock while a decode is waiting", async () => {
    const { app, adapter, headers } = setup(); adapter.mode = "never";
    expect((await app.inject({ method: "POST", url: "/api/v1/camera/capture", headers })).statusCode).toBe(202);
    const second = await app.inject({ method: "POST", url: "/api/v1/camera/capture", headers });
    expect(second.statusCode).toBe(409); expect(second.json().error).toBe("capture_in_progress");
  });

  it("rejects the daily cap before a stream starts", async () => {
    const { app, db, adapter, headers } = setup();
    db.prepare("UPDATE automation_schedule SET daily_capture_cap=1").run();
    db.prepare("INSERT INTO scan_jobs (id,source,status,progress,created_at) VALUES ('old','camera','failed','done',?)").run(new Date(Date.now() - 61_000).toISOString());
    const response = await app.inject({ method: "POST", url: "/api/v1/camera/capture", headers });
    expect(response.statusCode).toBe(429); expect(response.json().error).toMatch(/^daily_capture_cap/); expect(adapter.stopped).toBe(0);
  });

  it("rejects a second wake inside the minimum capture interval", async () => {
    const { app, db, adapter, headers } = setup();
    db.prepare("INSERT INTO scan_jobs (id,source,status,progress,created_at) VALUES ('recent','camera','done','done',?)").run(new Date().toISOString());
    const response = await app.inject({ method: "POST", url: "/api/v1/camera/capture", headers });
    expect(response.statusCode).toBe(429); expect(response.json().error).toMatch(/^capture_rate_limited/); expect(adapter.stopped).toBe(0);
  });

  it("stops the stream after the bounded decode timeout", async () => {
    const { app, db, adapter, headers } = setup(); adapter.mode = "never";
    db.prepare("UPDATE automation_schedule SET capture_timeout_seconds=3,max_stream_duration_seconds=3,candidate_frame_count=1,capture_retries=0").run();
    const response = await app.inject({ method: "POST", url: "/api/v1/camera/capture", headers });
    await wait(3_250);
    expect(adapter.stopped).toBeGreaterThan(0);
    expect((db.prepare("SELECT status FROM scan_jobs WHERE id=?").get(response.json().scan.id) as any).status).toBe("failed");
  });
});
