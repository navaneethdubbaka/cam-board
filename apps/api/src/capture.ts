import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { once } from "node:events";
import type { CameraStream } from "./camera.js";

export type CaptureSettings = {
  maxStreamDurationSeconds: number;
  captureTimeoutSeconds: number;
  candidateFrameCount: number;
  captureRetries: number;
  minIntervalSeconds: number;
  dailyCap: number;
};
export const defaultCaptureSettings: CaptureSettings = {
  maxStreamDurationSeconds: 15,
  captureTimeoutSeconds: 12,
  candidateFrameCount: 5,
  captureRetries: 1,
  minIntervalSeconds: 60,
  dailyCap: 96,
};
export class CaptureLock {
  private held = false;
  acquire() { if (this.held) return false; this.held = true; return true; }
  release() { this.held = false; }
  get active() { return this.held; }
}
export type FrameScore = { path: string; sharpness: number; brightness: number; score: number; usable: boolean; reason?: string };
const ffmpeg = () => process.env.FFMPEG_PATH || "ffmpeg";

function jpegDimensions(buffer: Buffer): { width: number; height: number } | null {
  if (buffer.length < 12 || buffer[0] !== 0xff || buffer[1] !== 0xd8) return null;
  let i = 2;
  while (i + 8 < buffer.length) {
    if (buffer[i] !== 0xff) { i++; continue; }
    while (buffer[i] === 0xff) i++;
    const marker = buffer[i++];
    if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (i + 2 > buffer.length) return null;
    const length = buffer.readUInt16BE(i);
    if (length < 2 || i + length > buffer.length) return null;
    if ((marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7) || (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf)) {
      return { height: buffer.readUInt16BE(i + 3), width: buffer.readUInt16BE(i + 5) };
    }
    i += length;
  }
  return null;
}

async function grayPixels(file: string): Promise<Buffer> {
  const child = spawn(ffmpeg(), ["-v", "error", "-i", file, "-frames:v", "1", "-vf", "format=gray", "-f", "rawvideo", "pipe:1"], { stdio: ["ignore", "pipe", "pipe"] });
  const output: Buffer[] = [], errors: Buffer[] = [];
  child.stdout.on("data", (data: Buffer) => output.push(data)); child.stderr.on("data", (data: Buffer) => errors.push(data));
  const [code] = await once(child, "close") as [number | null];
  if (code !== 0) throw new Error(`ffmpeg could not decode candidate JPEG: ${Buffer.concat(errors).toString("utf8").trim() || `exit ${code}`}`);
  return Buffer.concat(output);
}

export async function scoreFrame(file: string): Promise<FrameScore> {
  const image = fs.readFileSync(file); const dimensions = jpegDimensions(image);
  if (!dimensions || dimensions.width < 8 || dimensions.height < 8) return { path: file, sharpness: 0, brightness: 0, score: -Infinity, usable: false, reason: "invalid JPEG dimensions" };
  const pixels = await grayPixels(file);
  if (pixels.length !== dimensions.width * dimensions.height) return { path: file, sharpness: 0, brightness: 0, score: -Infinity, usable: false, reason: "JPEG decode produced an unexpected pixel count" };
  let total = 0, sum = 0, squares = 0;
  for (const value of pixels) total += value;
  for (let y = 1; y < dimensions.height - 1; y++) for (let x = 1; x < dimensions.width - 1; x++) {
    const n = y * dimensions.width + x;
    const laplacian = -4 * pixels[n] + pixels[n - 1] + pixels[n + 1] + pixels[n - dimensions.width] + pixels[n + dimensions.width];
    sum += laplacian; squares += laplacian * laplacian;
  }
  const count = (dimensions.width - 2) * (dimensions.height - 2);
  const sharpness = Math.max(0, squares / count - (sum / count) ** 2);
  const brightness = total / pixels.length;
  const usable = brightness >= 35 && brightness <= 252 && sharpness >= 20;
  const reason = usable ? undefined : brightness < 35 ? "too dark" : brightness > 252 ? "overexposed" : "too blurred";
  return { path: file, sharpness, brightness, score: Math.log1p(sharpness) * 100 - Math.abs(brightness - 180) * 0.2, usable, reason };
}

export async function selectBestFrame(files: string[]): Promise<FrameScore> {
  const scores = await Promise.all(files.map((file) => scoreFrame(file).catch((error) => ({ path: file, sharpness: 0, brightness: 0, score: -Infinity, usable: false, reason: error instanceof Error ? error.message : String(error) }))));
  const usable = scores.filter((score) => score.usable).sort((a, b) => b.score - a.score);
  if (!usable[0]) throw new Error(`No usable camera frame arrived (${scores.map((score) => score.reason || "unknown").join("; ")})`);
  return usable[0];
}

/** Decode exactly the codec Eufy reported, then return the sharpest usable JPEG. */
export async function decodeCandidates(stream: CameraStream, settings: CaptureSettings, workDir: string): Promise<{ best: FrameScore; all: FrameScore[] }> {
  const codec = stream.metadata.videoCodec === 0 ? "h264" : stream.metadata.videoCodec === 1 ? "hevc" : null;
  if (!codec) throw new Error(`Eufy reported unsupported/unknown video codec ${stream.metadata.videoCodec}; no frame was saved`);
  fs.mkdirSync(workDir, { recursive: true, mode: 0o700 });
  const pattern = path.join(workDir, "candidate-%03d.jpg");
  const child = spawn(ffmpeg(), ["-v", "error", "-f", codec, "-i", "pipe:0", "-an", "-frames:v", String(settings.candidateFrameCount), "-q:v", "2", pattern], { stdio: ["pipe", "ignore", "pipe"] });
  const errors: Buffer[] = []; child.stderr.on("data", (data: Buffer) => errors.push(data));
  const timer = setTimeout(() => { stream.video.unpipe(child.stdin); stream.video.destroy(); child.kill("SIGKILL"); }, settings.captureTimeoutSeconds * 1000);
  const streamError = (error: Error) => child.stdin.destroy(error);
  stream.video.once("error", streamError); stream.video.pipe(child.stdin);
  let code: number | null;
  try { [code] = await once(child, "close") as [number | null]; } finally { clearTimeout(timer); stream.video.removeListener("error", streamError); stream.video.unpipe(child.stdin); }
  const files = fs.readdirSync(workDir).filter((name) => name.endsWith(".jpg")).sort().map((name) => path.join(workDir, name));
  if (code !== 0 || files.length < settings.candidateFrameCount) {
    throw new Error(`No complete set of decodable camera frames arrived (${files.length}/${settings.candidateFrameCount}); ${Buffer.concat(errors).toString("utf8").trim() || `ffmpeg exit ${code}`}`);
  }
  const all = await Promise.all(files.map((file) => scoreFrame(file).catch((error) => ({ path: file, sharpness: 0, brightness: 0, score: -Infinity, usable: false, reason: error instanceof Error ? error.message : String(error) }))));
  const usable = all.filter((score) => score.usable).sort((a, b) => b.score - a.score);
  if (!usable[0]) throw new Error(`No usable camera frame arrived (${all.map((score) => score.reason || "unknown").join("; ")})`);
  return { best: usable[0], all };
}
