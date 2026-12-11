import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { afterAll, describe, expect, it } from "vitest";
import { CaptureLock, decodeCandidates, selectBestFrame } from "./capture.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cam-board-capture-"));
const ffmpeg = process.env.FFMPEG_PATH || "ffmpeg";
function makeJpeg(name: string, filter?: string) {
  const target = path.join(dir, name);
  execFileSync(ffmpeg, ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=1", "-frames:v", "1", ...(filter ? ["-vf", filter] : []), "-q:v", "2", target]);
  return target;
}
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("camera frame capture", () => {
  it("picks the sharpest usable candidate", async () => {
    const blurred = makeJpeg("blurred.jpg", "gblur=sigma=12");
    const sharp = makeJpeg("sharp.jpg");
    const best = await selectBestFrame([blurred, sharp]);
    expect(best.path).toBe(sharp);
    expect(best.sharpness).toBeGreaterThan(20);
  });

  it("rejects a dark and blurred candidate set", async () => {
    const dark = makeJpeg("dark.jpg", "eq=brightness=-1");
    const blur = makeJpeg("very-blurred.jpg", "gblur=sigma=20");
    await expect(selectBestFrame([dark, blur])).rejects.toThrow("No usable camera frame");
  });

  it("decodes the codec-reported mock H.264 stream into candidates", async () => {
    const video = path.join(dir, "mock.h264");
    execFileSync(ffmpeg, ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=5", "-frames:v", "5", "-c:v", "libx264", "-f", "h264", video]);
    const stream = { video: Readable.from([fs.readFileSync(video)]), metadata: { videoCodec: 0, videoFPS: 5, videoWidth: 320, videoHeight: 180, audioCodec: 0 } };
    const result = await decodeCandidates(stream, { maxStreamDurationSeconds: 5, captureTimeoutSeconds: 3, candidateFrameCount: 5, captureRetries: 0, minIntervalSeconds: 60, dailyCap: 96 }, path.join(dir, "decoded"));
    expect(result.all).toHaveLength(5);
    expect(result.best.usable).toBe(true);
  });

  it("makes a second concurrent capture wait for the first lock", () => {
    const lock = new CaptureLock();
    expect(lock.acquire()).toBe(true);
    expect(lock.acquire()).toBe(false);
    lock.release();
    expect(lock.acquire()).toBe(true);
  });
});
