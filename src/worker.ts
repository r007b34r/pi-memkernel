import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { homedir } from "node:os";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

// One request at a time over private stdio. No port, daemon, shared model state or prompt in argv.
export class LocalWorker {
  private child?: ChildProcessWithoutNullStreams;
  private tail = Promise.resolve();
  private idle?: ReturnType<typeof setTimeout>;
  private closed = false;

  constructor(private python: string, private dir: string, private capacity: number) {}

  request<T>(body: Record<string, unknown>): Promise<T> {
    const result = this.tail.then(() => this.send<T>(body));
    this.tail = result.then(() => undefined, () => undefined);
    return result;
  }

  private send<T>(body: Record<string, unknown>): Promise<T> {
    if (this.closed) throw new Error("Memory worker is closed");
    clearTimeout(this.idle);
    if (!this.child) {
      const script = fileURLToPath(new URL("./local.py", import.meta.url));
      const env: NodeJS.ProcessEnv = { HOME: homedir(), PATH: process.env.PATH };
      for (const key of ["SystemRoot", "USERPROFILE", "LOCALAPPDATA", "TMP", "TEMP", "TMPDIR"]) {
        if (process.env[key]) env[key] = process.env[key];
      }
      const worker = spawn(this.python, ["-I", "-B", "-X", "utf8", script, this.dir, String(this.capacity)], { env, windowsHide: true });
      worker.stderr.resume();
      worker.once("exit", () => { if (this.child === worker) this.child = undefined; });
      this.child = worker;
    }
    const child = this.child;
    return new Promise<T>((resolve, reject) => {
      const lines = createInterface({ input: child.stdout });
      const timer = setTimeout(() => fail(new Error("Memory worker timed out")), 30000);
      const finish = () => {
        clearTimeout(timer);
        child.off("error", fail);
        child.stdin.off("error", fail);
        lines.off("close", fail);
        lines.close();
      };
      const fail = (err?: Error) => {
        finish();
        child.kill();
        this.child = undefined;
        reject(err ?? new Error("Memory worker stopped. Check Python, MemKernel and Qwen3 installation."));
      };
      child.once("error", fail);
      child.stdin.once("error", fail);
      lines.once("close", fail);
      lines.once("line", line => {
        let reply;
        try { reply = JSON.parse(line); }
        catch { fail(new Error("Invalid memory worker response")); return; }
        finish();
        this.idle = setTimeout(() => { child.stdin.end(); this.child = undefined; }, 60000);
        this.idle.unref();
        if (reply.error) reject(new Error(reply.error));
        else resolve(reply.result);
      });
      child.stdin.write(JSON.stringify(body) + "\n");
    });
  }

  async close() {
    await this.tail;
    this.closed = true;
    clearTimeout(this.idle);
    this.child?.stdin.end();
  }
}
