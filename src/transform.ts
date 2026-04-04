export type ApiFormat = "openai" | "anthropic";

export function buildReverseMap(
  mappings: Record<string, string>
): Record<string, string> {
  const reverse: Record<string, string> = {};
  for (const [alias, real] of Object.entries(mappings)) {
    reverse[real] = alias;
  }
  return reverse;
}

/**
 * Replace model alias with real model name in a parsed request body.
 * Mutates a shallow copy — does not modify the original object.
 */
export function transformRequestBody(
  body: Record<string, unknown>,
  mappings: Record<string, string>
): Record<string, unknown> {
  const model = body.model;
  if (typeof model !== "string") return body;
  const mapped = mappings[model];
  if (mapped === undefined) return body;
  return { ...body, model: mapped };
}

/**
 * Replace real model name with alias in a parsed response body.
 * Uses the reverse mapping (real → alias).
 */
export function transformResponseBody(
  body: Record<string, unknown>,
  reverseMappings: Record<string, string>
): Record<string, unknown> {
  const model = body.model;
  if (typeof model !== "string") return body;
  const alias = reverseMappings[model];
  if (alias === undefined) return body;
  return { ...body, model: alias };
}

/**
 * Transform a single SSE data payload JSON string.
 * Returns the (possibly modified) JSON string.
 */
function transformSsePayload(
  payload: string,
  reverseMappings: Record<string, string>,
  format: ApiFormat
): string {
  // OpenAI: model is at top-level
  // Anthropic: model is at data.message.model, only in message_start events
  if (format === "anthropic") {
    // Quick check to avoid parsing every event
    if (!payload.includes('"message_start"')) return payload;
    try {
      const parsed = JSON.parse(payload) as Record<string, unknown>;
      if (parsed.type !== "message_start") return payload;
      const message = parsed.message as Record<string, unknown> | undefined;
      if (!message || typeof message.model !== "string") return payload;
      const alias = reverseMappings[message.model];
      if (alias === undefined) return payload;
      return JSON.stringify({
        ...parsed,
        message: { ...message, model: alias },
      });
    } catch {
      return payload;
    }
  }

  // OpenAI format: model at top level
  // Quick check: skip if no "model" key to avoid unnecessary parse
  if (!payload.includes('"model"')) return payload;
  try {
    const parsed = JSON.parse(payload) as Record<string, unknown>;
    if (typeof parsed.model !== "string") return payload;
    const alias = reverseMappings[parsed.model];
    if (alias === undefined) return payload;
    return JSON.stringify({ ...parsed, model: alias });
  } catch {
    return payload;
  }
}

/**
 * Transform a raw SSE text chunk (possibly containing multiple events).
 * Maintains line integrity — only processes complete lines.
 */
export function transformSseLines(
  text: string,
  reverseMappings: Record<string, string>,
  format: ApiFormat
): string {
  const lines = text.split("\n");
  const result: string[] = [];

  for (const line of lines) {
    if (!line.startsWith("data: ")) {
      result.push(line);
      continue;
    }
    const payload = line.slice(6);
    if (payload === "[DONE]") {
      result.push(line);
      continue;
    }
    const transformed = transformSsePayload(payload, reverseMappings, format);
    result.push("data: " + transformed);
  }

  return result.join("\n");
}

/**
 * Build a TransformStream that rewrites model names in SSE responses.
 * Buffers across chunk boundaries to ensure only complete lines are processed.
 */
export function buildSseTransformStream(
  reverseMappings: Record<string, string>,
  format: ApiFormat
): TransformStream<Uint8Array, Uint8Array> {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let lineBuffer = "";

  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      const text = decoder.decode(chunk, { stream: true });
      const combined = lineBuffer + text;

      // Only process up to the last newline; buffer the rest
      const lastNL = combined.lastIndexOf("\n");
      if (lastNL === -1) {
        lineBuffer = combined;
        return;
      }

      const complete = combined.slice(0, lastNL + 1);
      lineBuffer = combined.slice(lastNL + 1);

      const transformed = transformSseLines(complete, reverseMappings, format);
      controller.enqueue(encoder.encode(transformed));
    },

    flush(controller) {
      if (lineBuffer) {
        const transformed = transformSseLines(
          lineBuffer,
          reverseMappings,
          format
        );
        controller.enqueue(encoder.encode(transformed));
        lineBuffer = "";
      }
    },
  });
}
