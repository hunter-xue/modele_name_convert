import { appendFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";

const SEP = "=".repeat(80);

export class Logger {
  private requestsPath: string;
  private responsesPath: string;

  // Separate promise chains per file ensure writes to the same file are
  // serialized, preventing interleaved log entries under concurrent requests.
  private requestQueue: Promise<void> = Promise.resolve();
  private responseQueue: Promise<void> = Promise.resolve();

  constructor(logDir: string) {
    // Ensure the log directory exists synchronously at startup so every
    // subsequent write can safely fire-and-forget.
    if (!existsSync(logDir)) {
      Bun.spawnSync(["mkdir", "-p", logDir]);
    }
    this.requestsPath = path.join(logDir, "requests.log");
    this.responsesPath = path.join(logDir, "responses.log");
  }

  /** Fire-and-forget: log an incoming client request. */
  logRequest(
    method: string,
    url: string,
    headers: Headers,
    body: string | null
  ): void {
    const content = this._formatRequest(method, url, headers, body);
    this.requestQueue = this.requestQueue
      .then(() => appendFile(this.requestsPath, content, "utf-8"))
      .catch((e) => console.error("[logger] failed to write request log:", e));
  }

  /** Fire-and-forget: log a non-streaming upstream response. */
  logResponse(
    method: string,
    url: string,
    status: number,
    headers: Headers,
    body: string
  ): void {
    const content = this._formatResponse(method, url, status, headers, body);
    this.responseQueue = this.responseQueue
      .then(() => appendFile(this.responsesPath, content, "utf-8"))
      .catch((e) => console.error("[logger] failed to write response log:", e));
  }

  /**
   * Returns a TransformStream<Uint8Array, Uint8Array> that passes all chunks
   * through unchanged while accumulating the full SSE text. When the stream
   * ends, the accumulated content is written to the response log via the
   * serialized write queue (fire-and-forget).
   */
  buildStreamingResponseLogger(
    method: string,
    url: string,
    status: number,
    headers: Headers
  ): TransformStream<Uint8Array, Uint8Array> {
    const decoder = new TextDecoder();
    let accumulated = "";

    // Capture queue reference so the flush closure can enqueue on it
    const enqueueResponse = (content: string) => {
      this.responseQueue = this.responseQueue
        .then(() => appendFile(this.responsesPath, content, "utf-8"))
        .catch((e) => console.error("[logger] failed to write streaming response log:", e));
    };

    const formatResponse = this._formatResponse.bind(this);

    return new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        accumulated += decoder.decode(chunk, { stream: true });
        controller.enqueue(chunk);
      },
      flush(_controller) {
        // Flush any remaining decoder state
        accumulated += decoder.decode();
        enqueueResponse(formatResponse(method, url, status, headers, accumulated));
      },
    });
  }

  private _formatRequest(
    method: string,
    url: string,
    headers: Headers,
    body: string | null
  ): string {
    const ts = new Date().toISOString();
    let out = `\n${SEP}\nREQUEST  ${ts}  ${method} ${url}\n${SEP}\n`;
    for (const [k, v] of headers.entries()) {
      out += `${k}: ${v}\n`;
    }
    if (body) {
      out += `\n${body}\n`;
    }
    return out;
  }

  private _formatResponse(
    method: string,
    url: string,
    status: number,
    headers: Headers,
    body: string
  ): string {
    const ts = new Date().toISOString();
    let out = `\n${SEP}\nRESPONSE ${ts}  ${status} ${method} ${url}\n${SEP}\n`;
    for (const [k, v] of headers.entries()) {
      out += `${k}: ${v}\n`;
    }
    if (body) {
      out += `\n${body}\n`;
    }
    return out;
  }
}
