import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  readFileSync,
  lstatSync,
  writeFileSync,
  rmSync,
} from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import type { LinkStart, LinkStatus } from "@runweave/shared/link";

const origin = z
  .string()
  .url()
  .refine((value) => {
    try {
      const u = new URL(value);
      return u.protocol === "https:" && u.origin === value;
    } catch {
      return false;
    }
  });
const profile = z
  .object({
    deviceId: z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/),
    hubOrigin: origin,
    publicOrigin: origin,
    lanOrigin: origin.optional(),
  })
  .strict();
const event = z.object({
  v: z.literal(1),
  instanceId: z.string(),
  generation: z.string(),
  state: z.string(),
  tlsSpkiSha256: z.string(),
});

function helper() {
  const dir = path.dirname(fileURLToPath(import.meta.url));
  return path.basename(dir) === "link"
    ? path.resolve(dir, "../../.native-artifacts/runweave-link")
    : path.join(dir, "runweave-link");
}

// All enrollment material comes from the local profile, never from an HTTP
// request. A button may enable the pre-provisioned route, not choose a target.
export class LinkSupervisor {
  private child?: ChildProcessWithoutNullStreams;
  private retry?: NodeJS.Timeout;
  private failures = 0;
  private backendOrigin = "";
  private desired = false;
  private closed = false;
  private status: LinkStatus = { state: "unconfigured", enabled: false };
  private readonly dir: string;
  private readonly marker: string;

  constructor(
    profileDir: string,
    private readonly identityId: string,
  ) {
    this.dir = path.join(profileDir, "link");
    this.marker = path.join(this.dir, "enabled");
  }

  start(port: number) {
    this.backendOrigin = "http://127.0.0.1:" + port;
    if (existsSync(this.marker)) {
      this.desired = true;
      this.launch();
    }
  }

  snapshot(): LinkStatus {
    if (this.desired) return this.status;
    return {
      enabled: false,
      state: existsSync(path.join(this.dir, "profile.json"))
        ? "disabled"
        : "unconfigured",
    };
  }

  async setEnabled(enabled: boolean) {
    if (this.closed || !this.backendOrigin) throw new Error("Link unavailable");
    if (!enabled) {
      rmSync(this.marker, { force: true });
      await this.stop();
    } else if (!this.desired) {
      this.readProfile();
      writeFileSync(this.marker, "", { flag: "wx", mode: 0o600 });
      this.desired = true;
      this.failures = 0;
      this.launch();
    }
    return this.snapshot();
  }

  private readProfile() {
    const file = path.join(this.dir, "profile.json");
    const dir = lstatSync(this.dir);
    const stat = lstatSync(file);
    if (
      !dir.isDirectory() ||
      (dir.mode & 0o077) !== 0 ||
      dir.uid !== process.getuid?.() ||
      stat.uid !== dir.uid ||
      !stat.isFile() ||
      stat.size > 4096
    )
      throw new Error("Invalid Link profile");
    const cfg = profile.parse(JSON.parse(readFileSync(file, "utf8")));
    if (!this.identityId || cfg.publicOrigin === cfg.hubOrigin)
      throw new Error("Missing Link identity");
    return cfg;
  }

  private launch() {
    if (this.closed || !this.desired || this.child) return;
    try {
      const cfg = this.readProfile();
      const start: LinkStart = {
        ...cfg,
        type: "start",
        v: 1,
        instanceId: randomUUID(),
        backendOrigin: this.backendOrigin,
        credentialRef: path.join(this.dir, "token"),
        certificateRef: path.join(this.dir, "mac.pem"),
        keyRef: path.join(this.dir, "mac.key"),
      };
      const child = spawn(helper(), [], { stdio: "pipe", env: {} });
      this.child = child;
      this.status = { enabled: true, state: "connecting" };
      const began = Date.now();
      const lines = createInterface({ input: child.stdout });
      lines.on("line", (line) => {
        if (this.child !== child || !this.desired) return;
        try {
          const msg = event.parse(JSON.parse(line));
          if (msg.instanceId !== start.instanceId) return;
          const state = msg.state;
          if (state === "ready" || state === "verified") {
            if (
              !msg.generation ||
              !/^[A-Za-z0-9_-]{43}$/.test(msg.tlsSpkiSha256)
            )
              throw new Error();
            this.status = {
              enabled: true,
              state,
              route: {
                version: 1,
                origin: cfg.publicOrigin,
                lanOrigin: cfg.lanOrigin,
                identityId: this.identityId,
                tlsSpkiSha256: msg.tlsSpkiSha256,
              },
            };
          } else if (state === "connecting" || state === "offline") {
            this.status = { enabled: true, state };
          } else
            this.status = {
              enabled: true,
              state: "failed",
              code: state.replace(/^failed:/, ""),
            };
        } catch {
          child.kill();
        }
      });
      child.stderr.resume();
      child.stdin.on("error", () => child.kill());
      child.on("error", () => {
        /* handled by close, including missing helper */
      });
      child.once("close", (code) => {
        lines.close();
        if (this.child !== child) return;
        this.child = undefined;
        if (!this.desired || this.closed) return;
        if (Date.now() - began > 60_000) this.failures = 0;
        if (this.status.state !== "failed")
          this.status = { state: "failed", enabled: true, code: "helper_exit" };
        if (code === 2 || ++this.failures > 3) return;
        this.retry = setTimeout(
          () => this.launch(),
          1000 * 2 ** (this.failures - 1),
        );
      });
      child.stdin.write(JSON.stringify(start) + "\n");
    } catch {
      this.status = { state: "failed", enabled: true, code: "configuration" };
    }
  }

  private async stop() {
    this.desired = false;
    clearTimeout(this.retry);
    const child = this.child;
    this.child = undefined;
    if (!child) return;
    await new Promise<void>((resolve) => {
      const timeout = setTimeout(() => child.kill("SIGKILL"), 3000);
      child.once("close", () => {
        clearTimeout(timeout);
        resolve();
      });
      child.stdin.end('{"type":"stop"}\n');
    });
  }

  dispose() {
    this.closed = true;
    return this.stop();
  }
}
