import type { Config } from "./config.ts";
import {
  transformRequestBody,
  transformResponseBody,
  buildSseTransformStream,
  type ApiFormat,
} from "./transform.ts";
import type { Logger } from "./logger.ts";

// Hop-by-hop headers that must not be forwarded
const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailers",
  "transfer-encoding",
  "upgrade",
  "host",
  "content-length",
]);

function detectApiFormat(pathname: string): ApiFormat {
  return pathname.startsWith("/v1/messages") ? "anthropic" : "openai";
}

function buildForwardedRequestHeaders(
  incoming: Headers,
  isJsonBody: boolean,
  newBodyLength?: number
): Headers {
  const headers = new Headers();
  for (const [key, value] of incoming.entries()) {
    const lower = key.toLowerCase();
    if (HOP_BY_HOP.has(lower)) continue;
    // Remove content-encoding: we re-serialize the body as raw JSON
    if (isJsonBody && lower === "content-encoding") continue;
    // Force no compression so streaming responses are plain text we can parse
    if (lower === "accept-encoding") continue;
    headers.set(key, value);
  }
  if (isJsonBody && newBodyLength !== undefined) {
    headers.set("content-length", String(newBodyLength));
  }
  return headers;
}

function buildForwardedResponseHeaders(upstream: Headers): Headers {
  const headers = new Headers();
  for (const [key, value] of upstream.entries()) {
    const lower = key.toLowerCase();
    if (HOP_BY_HOP.has(lower)) continue;
    // set-cookie must be skipped here and appended individually below,
    // because Headers.entries() folds multiple set-cookie values into one
    // comma-separated string, which breaks cookie semantics.
    if (lower === "set-cookie") continue;
    headers.set(key, value);
  }
  // Append each set-cookie header individually to preserve separate values
  for (const cookie of upstream.getSetCookie()) {
    headers.append("set-cookie", cookie);
  }
  return headers;
}

function errorResponse(status: number, message: string): Response {
  return new Response(JSON.stringify({ error: { message, type: "proxy_error" } }), {
    status,
    headers: { "content-type": "application/json" },
  });
}

export async function handleRequest(
  req: Request,
  config: Config,
  logger?: Logger
): Promise<Response> {
  const url = new URL(req.url);
  const upstreamUrl = config.target + url.pathname + url.search;
  const method = req.method.toUpperCase();
  const format = detectApiFormat(url.pathname);

  const hasBody = method === "POST" || method === "PUT" || method === "PATCH";
  const contentType = req.headers.get("content-type") ?? "";
  const isJsonBody = hasBody && contentType.toLowerCase().includes("application/json");

  let forwardBody: string | ReadableStream | null = null;
  let parsedRequestBody: Record<string, unknown> | null = null;

  try {
    if (hasBody) {
      if (isJsonBody) {
        const rawText = await req.text();
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(rawText) as Record<string, unknown>;
        } catch {
          return errorResponse(400, "Invalid JSON in request body");
        }
        parsedRequestBody = parsed;
        const transformed = transformRequestBody(parsed, config.mappings);
        forwardBody = JSON.stringify(transformed);
      } else {
        // Non-JSON (multipart, etc.): pass raw body stream through
        forwardBody = req.body;
      }
    }

    // Build a per-request reverse map so that each response's model field is
    // restored to the exact alias this request sent, regardless of whether
    // multiple aliases share the same real model name.
    const requestedAlias = parsedRequestBody?.model as string | undefined;
    const realModel = requestedAlias ? config.mappings[requestedAlias] : undefined;
    const perRequestReverseMap: Record<string, string> =
      realModel && requestedAlias ? { [realModel]: requestedAlias } : {};

    // Log the incoming request (fire-and-forget).
    // Log the original client body (before model substitution) so the log
    // reflects exactly what the client sent.
    if (logger) {
      const logBody = parsedRequestBody !== null
        ? JSON.stringify(parsedRequestBody)
        : hasBody ? "(non-JSON body, not captured)" : null;
      logger.logRequest(method, upstreamUrl, req.headers, logBody);
    }

    const encoder = new TextEncoder();
    const bodyBytes =
      isJsonBody && typeof forwardBody === "string"
        ? encoder.encode(forwardBody).byteLength
        : undefined;

    const forwardHeaders = buildForwardedRequestHeaders(
      req.headers,
      isJsonBody,
      bodyBytes
    );

    let upstreamResponse: Response;
    try {
      upstreamResponse = await fetch(upstreamUrl, {
        method,
        headers: forwardHeaders,
        body: forwardBody,
      });
    } catch (e) {
      console.error(`[proxy] upstream fetch error ${method} ${url.pathname}:`, e);
      return errorResponse(502, `Upstream unreachable: ${e}`);
    }

    // Detect streaming solely from the upstream response content-type.
    // Do NOT use parsedRequestBody.stream — the upstream may return a JSON error
    // even for stream=true requests, and we must not treat JSON as SSE.
    const upstreamContentType = upstreamResponse.headers.get("content-type") ?? "";
    const isStreaming = upstreamContentType.includes("text/event-stream");

    if (isStreaming) {
      // --- Streaming path ---
      if (!upstreamResponse.body) {
        return errorResponse(502, "Upstream returned empty streaming body");
      }

      const responseHeaders = buildForwardedResponseHeaders(upstreamResponse.headers);
      responseHeaders.delete("content-length");
      // Body is piped as raw bytes without decompression; remove content-encoding
      // so the client does not attempt to decompress an already-plain stream.
      // (accept-encoding was stripped from the request, so compression is unlikely,
      // but we must not lie to the client if the upstream ignored that.)
      responseHeaders.delete("content-encoding");
      responseHeaders.set("content-type", "text/event-stream; charset=utf-8");
      responseHeaders.set("cache-control", "no-cache");
      responseHeaders.set("x-accel-buffering", "no");

      // Chain: upstream → sseTransform → (optional logCapture) → client
      const sseTransform = buildSseTransformStream(perRequestReverseMap, format);
      upstreamResponse.body.pipeTo(sseTransform.writable).catch((e) => {
        console.error(`[proxy] stream pipe error ${method} ${url.pathname}:`, e);
      });

      let outStream: ReadableStream<Uint8Array> = sseTransform.readable;
      if (logger) {
        const logCapture = logger.buildStreamingResponseLogger(
          method, upstreamUrl, upstreamResponse.status, responseHeaders
        );
        outStream = outStream.pipeThrough(logCapture);
      }

      return new Response(outStream, {
        status: upstreamResponse.status,
        headers: responseHeaders,
      });
    } else {
      // --- Non-streaming path ---
      const responseText = await upstreamResponse.text();

      let responseBody = responseText;
      const responseContentType = upstreamResponse.headers.get("content-type") ?? "";
      if (responseContentType.includes("application/json")) {
        try {
          const parsed = JSON.parse(responseText) as Record<string, unknown>;
          const transformed = transformResponseBody(parsed, perRequestReverseMap);
          responseBody = JSON.stringify(transformed);
        } catch {
          // Not valid JSON despite content-type header — pass through as-is
          responseBody = responseText;
        }
      }

      const responseHeaders = buildForwardedResponseHeaders(upstreamResponse.headers);
      // .text() decompresses the body, so content-encoding no longer applies
      responseHeaders.delete("content-encoding");
      const bodyBytes = encoder.encode(responseBody).byteLength;
      responseHeaders.set("content-length", String(bodyBytes));

      // Log the final response body (after model substitution).
      if (logger) {
        logger.logResponse(method, upstreamUrl, upstreamResponse.status, responseHeaders, responseBody);
      }

      return new Response(responseBody, {
        status: upstreamResponse.status,
        headers: responseHeaders,
      });
    }
  } catch (e) {
    console.error(`[proxy] unexpected error ${method} ${url.pathname}:`, e);
    return errorResponse(500, `Internal proxy error: ${e}`);
  }
}
