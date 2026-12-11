import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { EufySecurity, P2PConnectionType, type Device, type StreamMetadata } from "eufy-security-client";

export type CameraCredentials = { email: string; password: string; countryCode: string };
export type CameraDevice = { serial: string; name: string; model: string; battery?: number };
export type CameraState = "not_configured" | "authenticating" | "needs_2fa" | "connected" | "error";
export type CameraStatus = { status: CameraState; detail?: string; lastError?: string; battery?: number; devices?: CameraDevice[]; deviceId?: string; deviceName?: string; challengeType?: "email" | "captcha"; streaming?: boolean };
export type CameraStream = { video: Readable; metadata: StreamMetadata };

/** This deliberately small boundary lets capture be tested without Eufy hardware. */
export interface CameraAdapter {
  connect(credentials: CameraCredentials): Promise<void>;
  challenge?(answer: string): Promise<void>;
  listDevices(): Promise<CameraDevice[]>;
  selectDevice(serial: string): Promise<void>;
  status(): Promise<CameraStatus>;
  startStream(deviceId: string, maxDurationSeconds: number): Promise<CameraStream>;
  stopStream(): Promise<void>;
  disconnect(): Promise<void>;
  capabilities(): string[];
}

export class DemoUploadAdapter implements CameraAdapter {
  async connect(): Promise<void> { throw new Error("Demo upload mode has no camera connection"); }
  async listDevices(): Promise<CameraDevice[]> { return []; }
  async selectDevice(): Promise<void> { throw new Error("No camera is connected"); }
  async status(): Promise<CameraStatus> { return { status: "not_configured", detail: "Demo upload mode: no camera configured" }; }
  async startStream(): Promise<CameraStream> { throw new Error("Demo upload adapter cannot stream"); }
  async stopStream(): Promise<void> {}
  async disconnect(): Promise<void> {}
  capabilities(): string[] { return ["upload"]; }
}

/** Kept for the primitive test; capture tests supply useful video streams directly. */
export class MockAdapter extends DemoUploadAdapter {
  stopped = false;
  override async connect(): Promise<void> {}
  override async startStream(): Promise<CameraStream> { return { video: Readable.from([]), metadata: { videoCodec: 0, videoFPS: 0, videoWidth: 0, videoHeight: 0, audioCodec: 0 } }; }
  override async stopStream(): Promise<void> { this.stopped = true; }
  override async status(): Promise<CameraStatus> { return { status: "connected" }; }
}

/**
 * Eufy 4.1.1 emits raw Annex-B H.264/H.265 bytes as `videostream` on
 * `station livestream start`; it is not an RTSP URL or a still-image API.
 */
export class EufyAdapter implements CameraAdapter {
  private client?: EufySecurity;
  private state: CameraState = "not_configured";
  private lastError?: string;
  private challengeState?: { type: "email" | "captcha"; captchaId?: string };
  private devices: CameraDevice[] = [];
  private devicesResolved = false;
  private selectedDevice?: string;
  private streamingDevice?: string;
  private streamLock = false;
  private readonly persistentDir: string;

  constructor(dataDir: string, selectedDevice?: string) { this.persistentDir = path.join(dataDir, "eufy"); this.selectedDevice = selectedDevice; }
  private setError(error: unknown) { this.state = "error"; this.lastError = error instanceof Error ? error.message : String(error); }
  private async newClient(credentials: CameraCredentials) {
    fs.mkdirSync(this.persistentDir, { recursive: true, mode: 0o700 });
    const client = await EufySecurity.initialize({ username: credentials.email, password: credentials.password, country: credentials.countryCode, persistentDir: this.persistentDir, p2pConnectionSetup: P2PConnectionType.QUICKEST, pollingIntervalMinutes: 0, eventDurationSeconds: 10 });
    client.on("tfa request", () => { this.challengeState = { type: "email" }; this.state = "needs_2fa"; });
    client.on("captcha request", (captchaId) => { this.challengeState = { type: "captcha", captchaId }; this.state = "needs_2fa"; });
    client.on("connection error", (error) => this.setError(error)); this.client = client;
  }
  private toDevice(device: Device): CameraDevice {
    const value = (device as Device & { getBatteryValue?: () => unknown }).getBatteryValue?.(); const battery = typeof value === "number" && Number.isFinite(value) ? value : undefined;
    return { serial: device.getSerial(), name: device.getName(), model: device.getModel(), ...(battery === undefined ? {} : { battery }) };
  }
  private async resolveDevices() {
    if (!this.client) throw new Error("Eufy client is not initialized");
    this.devices = (await this.client.getDevices()).filter((device) => device.isCamera()).map((device) => this.toDevice(device)); this.devicesResolved = true;
    try { fs.chmodSync(path.join(this.persistentDir, "persistent.json"), 0o600); } catch { /* created after first login */ }
  }
  async connect(credentials: CameraCredentials): Promise<void> {
    await this.disconnect(); this.state = "authenticating"; this.lastError = undefined; this.devices = []; this.devicesResolved = false; this.challengeState = undefined;
    try { await this.newClient(credentials); await this.client!.connect(); const status = await this.status(); if (status.status === "needs_2fa") return; if (status.status === "error" || !this.client!.isConnected()) throw new Error(this.lastError || "Eufy cloud authentication did not establish a connection"); await this.resolveDevices(); this.state = "connected"; } catch (error) { this.setError(error); throw error; }
  }
  async challenge(answer: string): Promise<void> {
    if (!this.client || !this.challengeState) throw new Error("No Eufy authentication challenge is pending"); const challenge = this.challengeState; this.state = "authenticating"; this.lastError = undefined;
    try { await this.client.connect(challenge.type === "captcha" ? { force: false, captcha: { captchaId: challenge.captchaId!, captchaCode: answer } } : { force: false, verifyCode: answer }); const status = await this.status(); if (status.status === "needs_2fa") return; if (status.status === "error" || !this.client.isConnected()) throw new Error(this.lastError || "Eufy verification was not accepted"); await this.resolveDevices(); this.challengeState = undefined; this.state = "connected"; } catch (error) { this.setError(error); throw error; }
  }
  async listDevices(): Promise<CameraDevice[]> { return this.state === "connected" && this.devicesResolved ? this.devices : []; }
  async selectDevice(serial: string): Promise<void> { if (!this.devicesResolved || !this.devices.some((device) => device.serial === serial)) throw new Error("Selected Eufy camera was not discovered"); this.selectedDevice = serial; }
  async status(): Promise<CameraStatus> {
    const selected = this.devices.find((device) => device.serial === this.selectedDevice);
    return { status: this.state, detail: this.lastError, lastError: this.lastError, ...(selected?.battery === undefined ? {} : { battery: selected.battery }), ...(selected ? { deviceName: selected.name } : {}), ...(this.selectedDevice ? { deviceId: this.selectedDevice } : {}), ...(this.challengeState ? { challengeType: this.challengeState.type } : {}), streaming: this.streamLock, devices: this.devicesResolved ? this.devices : [] };
  }
  async startStream(deviceId: string, maxDurationSeconds: number): Promise<CameraStream> {
    if (!this.client || this.state !== "connected") throw new Error("Eufy camera is not connected"); if (this.streamLock) throw new Error("A camera stream is already active"); if (!this.devices.some((device) => device.serial === deviceId)) throw new Error("Selected Eufy camera was not discovered");
    this.streamLock = true; this.streamingDevice = deviceId; this.client.setCameraMaxLivestreamDuration(maxDurationSeconds); const client = this.client;
    return await new Promise<CameraStream>(async (resolve, reject) => {
      let settled = false;
      const cleanup = () => { clearTimeout(timer); client.off("station livestream start", started); };
      const fail = (error: unknown) => { if (!settled) { settled = true; cleanup(); reject(error); } };
      const started = (_station: unknown, device: Device, metadata: StreamMetadata, videostream: Readable) => { if (device.getSerial() !== deviceId) return; if (!settled) { settled = true; cleanup(); this.streamingDevice = deviceId; resolve({ video: videostream, metadata }); } };
      const timer = setTimeout(() => fail(new Error("Timed out waiting for Eufy P2P livestream metadata")), Math.max(1, maxDurationSeconds) * 1000);
      client.on("station livestream start", started);
      try { await client.startStationLivestream(deviceId); } catch (error) { fail(error); }
    });
  }
  async stopStream(): Promise<void> { const deviceId = this.streamingDevice; this.streamingDevice = undefined; this.streamLock = false; if (deviceId && this.client) await this.client.stopStationLivestream(deviceId).catch(() => undefined); }
  async disconnect(): Promise<void> { await this.stopStream(); this.client?.close(); this.client = undefined; this.devices = []; this.devicesResolved = false; this.challengeState = undefined; this.state = "not_configured"; this.lastError = undefined; }
  capabilities(): string[] { return ["cloud", "p2p", "annex-b-video", "h264-or-h265", "devices", "2fa-email", "captcha"]; }
}
