import type { AgentMessage } from "./protocol.ts";
import { AgentProblem } from "./system.ts";

type Size = { columns: number; rows: number };

/** What Incus answers when somebody opens the console of a VM. */
export type Opened = { id: string; metadata: { fds: Record<string, string> } };

/**
 * How often all consoles together may say something. The den closes the line of a machine that sends more
 * than 200 messages in ten seconds, and a VM that starts writes hundreds of lines.
 */
const pauseMs = 125;
const mostAtOnce = 48 * 1024;
/** What waits for a slow line. A screen shows no more than its end anyway. */
const mostWaiting = 256 * 1024;

type Open = {
  vm: string;
  data: WebSocket;
  control: WebSocket;
  waiting: Buffer[];
  size: Size;
  end(problem?: string): void;
};

export type VmConsolesOptions = {
  /** The socket of Incus. */
  socket: string;
  /** Opens the console of a VM that SnakeDen has made. */
  open(vm: string, size: Size): Promise<Opened>;
  send(message: AgentMessage): void;
  /** What the line to the den hasn't taken yet, in bytes. */
  waitingBytes(): number;
};

/**
 * The text consoles of VMs, for as long as somebody has one open in the app. Each VM has one at most: the
 * newest takes the place of the one before.
 */
export class VmConsoles {
  private readonly consoles = new Map<string, Open>();
  /** Those that Incus still opens, with whether somebody still wants them. */
  private timer: Timer | undefined;
  private readonly opening = new Map<string, { isWanted: boolean }>();

  constructor(private readonly options: VmConsolesOptions) {}

  async start(id: string, vm: string, size: Size): Promise<void> {
    const { send, socket, open } = this.options;
    const wish = { isWanted: true };
    this.opening.set(id, wish);
    try {
      // Incus has one line for each VM, and hands it to whoever comes last.
      for (const other of [...this.consoles.values()]) {
        if (other.vm === vm) {
          other.end("Somebody has opened this console somewhere else.");
        }
      }
      const { id: operation, metadata } = await open(vm, size);
      if (!wish.isWanted) return;
      const connect = (name: string) => {
        const secret = encodeURIComponent(metadata.fds[name] ?? "");
        const path = `/1.0/operations/${operation}/websocket?secret=${secret}`;
        const line = new WebSocket(`ws+unix://${socket}:${path}`);
        line.binaryType = "arraybuffer";
        return line;
      };
      const opened: Open = {
        ...{ vm, size, data: connect("0"), control: connect("control") },
        waiting: [],
        end: (problem) => {
          if (this.consoles.get(id) !== opened) return;
          this.consoles.delete(id);
          this.flush(id, opened);
          opened.data.close();
          opened.control.close();
          send({ type: "console-end", id, ...(problem && { problem }) });
        },
      };
      this.consoles.set(id, opened);
      const { data, control } = opened;
      data.onmessage = ({ data: part }) => {
        const bytes =
          typeof part === "string"
            ? Buffer.from(part)
            : Buffer.from(part as ArrayBuffer);
        if (bytes.length > 0) this.hear(id, opened, bytes);
      };
      data.onclose = () => opened.end();
      data.onerror = () => opened.end(failed);
      control.onopen = () => this.resize(id, opened.size);
      control.onclose = () => opened.end();
    } catch (error) {
      if (!(error instanceof AgentProblem)) {
        console.error(`Couldn't open the console of ${vm}:`, error);
      }
      const problem = error instanceof AgentProblem ? error.message : failed;
      if (wish.isWanted) send({ type: "console-end", id, problem });
    } finally {
      this.opening.delete(id);
    }
  }

  input(id: string, data: string): void {
    const found = this.consoles.get(id);
    if (found?.data.readyState !== WebSocket.OPEN) return;
    found.data.send(Buffer.from(data, "base64"));
  }

  resize(id: string, size: Size): void {
    const found = this.consoles.get(id);
    if (!found) return;
    found.size = size;
    if (found.control.readyState !== WebSocket.OPEN) return;
    const args = { width: String(size.columns), height: String(size.rows) };
    found.control.send(JSON.stringify({ command: "window-resize", args }));
  }

  stop(id: string): void {
    const wish = this.opening.get(id);
    if (wish) wish.isWanted = false;
    this.consoles.get(id)?.end();
  }

  /** The line to the den is gone, and with it everybody who looks. */
  stopAll(): void {
    for (const wish of this.opening.values()) wish.isWanted = false;
    for (const { end } of [...this.consoles.values()]) end();
  }

  private hear(id: string, console_: Open, bytes: Buffer): void {
    console_.waiting.push(bytes);
    let size = console_.waiting.reduce((sum, { length }) => sum + length, 0);
    while (size > mostWaiting) size -= console_.waiting.shift()!.length;
    if (this.timer) return;
    // The first one goes at once, so that a key is on the screen soon.
    this.flush(id, console_);
    const next = () => {
      this.timer = undefined;
      const found = this.consoles
        .entries()
        .find(([, { waiting }]) => waiting.length > 0);
      if (!found) return;
      const [id, one] = found;
      this.flush(id, one);
      // The others are first the next time.
      this.consoles.delete(id);
      this.consoles.set(id, one);
      this.timer = setTimeout(next, pauseMs);
    };
    this.timer = setTimeout(next, pauseMs);
  }

  private flush(id: string, console_: Open): void {
    if (this.options.waitingBytes() > mostWaiting) return;
    const all = Buffer.concat(console_.waiting);
    if (all.length === 0) return;
    console_.waiting =
      all.length > mostAtOnce ? [all.subarray(mostAtOnce)] : [];
    const data = all.subarray(0, mostAtOnce).toString("base64");
    this.options.send({ type: "console", id, data });
  }
}

const failed = "The console of this VM couldn't be opened. Try again.";
