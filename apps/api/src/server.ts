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
  resolveStoragePaths,
} from "./lib.js";
import { DemoUploadAdapter, type CameraAdapter } from "./camera.js";
import { Scheduler } from "./scheduler.js";
import { taskCreateSchema } from "@cam-board/shared";
import { parseVisionResult } from "./vision.js";
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dataDir = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : path.resolve(process.cwd(), "data");
const { databasePath, uploadsDir, setupTokenPath } =
  resolveStoragePaths(dataDir);
const preprocessWorker = path.resolve(root, "../../scripts/preprocess.py");
const execFileAsync = promisify(execFile);
type App = ReturnType<typeof Fastify>;
export function createApp(opts: { db?: any; adapter?: CameraAdapter } = {}) {
  const db = opts.db || getDb(databasePath);
  migrate(db);
  ensureDir(uploadsDir);
  const app = Fastify({ logger: true, trustProxy: false });
  const adapter = opts.adapter || new DemoUploadAdapter();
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
        db.prepare(
          "INSERT OR IGNORE INTO ignored_source_items VALUES (?,?,?,?)",
        ).run(id(), normalize(t.title), "manually deleted task", now());
      });
      audit("delete", "task", t.id);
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
  const captureLock = { busy: false };
  async function preprocess(scanId: string, filePath: string) {
    const processedPath = path.join(uploadsDir, `${scanId}.processed.png`);
    try {
      const { stdout } = await execFileAsync(
        process.env.PYTHON_BIN || "python3",
        [preprocessWorker, filePath, processedPath],
        { encoding: "utf8", maxBuffer: 1024 * 1024 },
      );
      const result = JSON.parse(String(stdout).trim());
      if (
        typeof result?.score !== "number" ||
        !Array.isArray(result.issues) ||
        !fs.existsSync(processedPath)
      )
        throw new Error("worker returned incomplete preprocessing output");
      const quality = { ...result, issues: result.issues.map(String) };
      return {
        processedPath,
        quality,
        good: quality.score >= 0.7 && quality.issues.length === 0 ? 1 : 0,
      };
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return {
        processedPath: null,
        quality: {
          score: 0,
          issues: [`OpenCV preprocessing failed; original retained: ${detail}`],
        },
        good: 0,
      };
    }
  }
  async function processScan(scanId: string, filePath: string) {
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
      const preprocessing = await preprocess(scanId, filePath);
      db.prepare("INSERT INTO camera_snapshots VALUES (?,?,?,?,?,?,?)").run(
        id(),
        scanId,
        filePath,
        preprocessing.processedPath,
        JSON.stringify(preprocessing.quality),
        preprocessing.good,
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
      const image = fs.readFileSync(filePath).toString("base64");
      const prompt = `Return JSON only. The top-level object MUST include detected_items as an array. Use this shape: {scan_id,image_quality:{score,issues},detected_items:[{original_text,normalized_title,description,item_type,explicit_date_time,due,estimated_duration_minutes,priority,completed,confidence,bbox,ambiguities,suggested_actions}]}. scan_id=${scanId}

item_type MUST be exactly one of: task, calendar_event, reminder, note, unknown. Headings, titles, separators, arrows and group labels MUST be note. Anything already done or crossed out MUST still be task with completed: true. Dates and times MUST be null when they are not written on the whiteboard. Do not infer dates or times. Use ISO-8601 only for explicitly written dates/times; otherwise use null.`;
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
      tx(() => {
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
          if (item.item_type !== "task" && item.item_type !== "reminder")
            continue;
          const norm = normalize(item.normalized_title);
          if (
            db
              .prepare(
                "SELECT 1 FROM ignored_source_items WHERE normalized_text=?",
              )
              .get(norm)
          )
            continue;
          const candidate = db
            .prepare(
              "SELECT w.*,m.task_id,t.manual_edited,t.completed FROM whiteboard_items w LEFT JOIN source_mappings m ON m.whiteboard_item_id=w.id LEFT JOIN tasks t ON t.id=m.task_id WHERE w.normalized_text=? ORDER BY w.created_at DESC LIMIT 1",
            )
            .get(norm) as any;
          const wid = id();
          db.prepare(
            "INSERT INTO whiteboard_items VALUES (?,?,?,?,?,?,?,?)",
          ).run(
            wid,
            scanId,
            item.original_text,
            norm,
            JSON.stringify(item.bbox || null),
            item.confidence,
            "seen",
            now(),
          );
          if (candidate?.task_id) {
            if (candidate.manual_edited) {
              if (item.completed && !candidate.completed)
                db.prepare(
                  "UPDATE tasks SET completed=1,updated_at=? WHERE id=?",
                ).run(now(), candidate.task_id);
            } else if (item.confidence >= 0.85)
              db.prepare(
                "UPDATE source_mappings SET last_seen_scan_id=?,updated_at=? WHERE whiteboard_item_id=?",
              ).run(scanId, now(), candidate.id);
            continue;
          }
          const near = db
            .prepare("SELECT id,title FROM tasks WHERE deleted_at IS NULL")
            .all() as any[];
          const match = near
            .map((t) => ({ ...t, s: similarity(t.title, norm) }))
            .sort((a, b) => b.s - a.s)[0];
          if (match && match.s >= 0.7) {
            if (match.s < 0.88)
              db.prepare("INSERT INTO review_queue VALUES (?,?,?,?,?,?,?)").run(
                id(),
                scanId,
                "ambiguous_match",
                JSON.stringify({ item, taskId: match.id, similarity: match.s }),
                "pending",
                now(),
                null,
              );
            else
              db.prepare("INSERT INTO source_mappings VALUES (?,?,?,?,?,?)").run(
                id(),
                wid,
                match.id,
                scanId,
                now(),
                now(),
              );
            continue;
          }
          if (item.confidence >= 0.85) {
            const tid = id();
            db.prepare(
              "INSERT INTO tasks (id,title,description,source,priority,completed,due_at,tags,subtasks,manual_edited,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
            ).run(
              tid,
              item.normalized_title,
              item.description || "",
              "whiteboard",
              item.priority || "normal",
              item.completed ? 1 : 0,
              item.due || null,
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
          } else
            db.prepare("INSERT INTO review_queue VALUES (?,?,?,?,?,?,?)").run(
              id(),
              scanId,
              "low_confidence",
              JSON.stringify(item),
              "pending",
              now(),
              null,
            );
        }
      });
      db.prepare(
        "UPDATE scan_jobs SET status='done',progress='done',finished_at=? WHERE id=?",
      ).run(now(), scanId);
      progress.set(scanId, "done");
      audit("scan_reconciled", "scan", scanId, { coercedItems });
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
      db.prepare(
        "INSERT INTO scan_jobs (id,source,status,progress,started_at,created_at) VALUES (?, 'demo','running','capturing',?,?)",
      ).run(scanId, now(), now());
      progress.set(scanId, "capturing");
      void processScan(scanId, dest);
      audit("scan_upload", "scan", scanId);
      return reply
        .code(202)
        .send({ scan: { id: scanId, source: "demo", status: "running" } });
    },
  );
  app.get("/api/v1/scans", { preHandler: auth }, async () => ({
    scans: db
      .prepare("SELECT * FROM scan_jobs ORDER BY created_at DESC LIMIT 100")
      .all(),
  }));
  app.get(
    "/api/v1/scans/:id",
    { preHandler: auth },
    async (req: any, reply) => {
      const s = db
        .prepare(
          "SELECT scan_jobs.*,scan_results.coerced_items FROM scan_jobs LEFT JOIN scan_results ON scan_results.scan_id=scan_jobs.id WHERE scan_jobs.id=?",
        )
        .get(req.params.id);
      return s || reply.code(404).send({ error: "not found" });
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
            `event: progress\\ndata: ${JSON.stringify({ stage: p })}\\n\\n`,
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
  app.get("/api/v1/camera/status", { preHandler: auth }, async () =>
    adapter.status(),
  );
  app.get("/api/v1/dashboard", { preHandler: auth }, async () => ({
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
    camera: await adapter.status(),
    lastScan: db
      .prepare("SELECT * FROM scan_jobs ORDER BY created_at DESC LIMIT 1")
      .get(),
  }));
  app.get("/api/v1/calendar/events", { preHandler: auth }, async () => ({
    events: db.prepare("SELECT * FROM calendar_events").all(),
  }));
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
        "INSERT INTO calendar_events VALUES (?,?,?,?,?,?,?,?,?,?,?)",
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
        now(),
        now(),
      );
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
  app.post(
    "/api/v1/settings/credentials",
    { preHandler: [auth, csrf] },
    async (req: any, reply) => {
      const b = req.body as any;
      try {
        const v = encrypt(JSON.stringify(b?.value || {}));
        db.prepare(
          "INSERT INTO encrypted_credentials VALUES (?,?,?,?,?,?,?) ON CONFLICT(kind) DO UPDATE SET ciphertext=excluded.ciphertext,iv=excluded.iv,tag=excluded.tag,updated_at=excluded.updated_at",
        ).run(id(), b.kind, v.ciphertext, v.iv, v.tag, now(), now());
        audit("credential_store", "credential", b.kind);
        return { ok: true };
      } catch (e) {
        return reply.code(400).send({ error: String(e) });
      }
    },
  );
  const scheduler = new Scheduler(db, async () => {
    /* camera scans require a configured real adapter; no fabricated capture */
  });
  scheduler.start();
  app.addHook("onClose", async () => scheduler.stop());
  const web = path.resolve(root, "../web/dist");
  if (fs.existsSync(web)) app.register(statik, { root: web, prefix: "/" });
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
