import { objectValue, type Protocol } from "./types";

const fallback = "The provider returned an error.";

function safeMessage(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) return fallback;
  // Reject opaque documents and credential-bearing messages rather than echoing them.
  if (
    /\b(?:bearer|authorization|api[-_ ]?key|token|password|secret)\b|sk-[\w-]+|https?:\/\/|[{}<>]/i.test(
      value
    )
  )
    return fallback;
  return Array.from(value.slice(0, 512), char => {
    const code = char.charCodeAt(0);
    return code < 32 || code === 127 ? " " : char;
  }).join("");
}

function safeIdentifier(value: unknown): string | undefined {
  return typeof value === "string" &&
    /^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/.test(value) &&
    !/token|secret|password|key|sk-/i.test(value)
    ? value
    : undefined;
}

export function upstreamErrorDetails(value: unknown) {
  const root = objectValue(value);
  const response = objectValue(root?.response);
  const source =
    objectValue(response?.error) || objectValue(root?.error) || objectValue(root?.detail) || root;
  const type =
    safeIdentifier(source?.type === "error" ? undefined : source?.type) ||
    safeIdentifier(source?.code);
  const code = safeIdentifier(source?.code) || safeIdentifier(root?.code);
  const message = safeMessage(
    source?.message ??
      source?.detail ??
      (typeof response?.error === "string" ? response.error : undefined) ??
      (typeof root?.error === "string" ? root.error : undefined) ??
      (typeof root?.detail === "string" ? root.detail : undefined) ??
      root?.message
  );
  return { message, type, code };
}

export function probeFailureMessage(text: string) {
  if (!text.trim()) return undefined;
  try {
    return upstreamErrorDetails(JSON.parse(text)).message;
  } catch {
    return safeMessage(text);
  }
}

export function makeClientError(
  protocol: Protocol,
  details: ReturnType<typeof upstreamErrorDetails>
) {
  const message = safeMessage(details.message);
  const type = safeIdentifier(details.type);
  const code = safeIdentifier(details.code);
  if (protocol === "anthropic-messages")
    return {
      type: "error",
      ...(code ? { code } : {}),
      error: { type: type || "api_error", ...(code ? { code } : {}), message },
    };
  return {
    error: {
      type: type || (protocol === "openai-responses" ? "server_error" : "upstream_error"),
      ...(code ? { code } : {}),
      message,
    },
  };
}

export function providerFailureKind(body: Uint8Array | string): "quota" | "credential" | undefined {
  if (typeof body === "string" ? body.length > 8_192 : body.byteLength > 8_192) return undefined;
  const text = typeof body === "string" ? body : new TextDecoder().decode(body);
  let payload: unknown;
  try {
    payload = JSON.parse(text) as unknown;
  } catch {
    payload = text;
  }

  const quotaCodes = new Set([
    "payment_required",
    "credit_balance_exhausted",
    "organization_spend_limit_exceeded",
    "project_spend_limit_exceeded",
    "organization_usage_limit_exceeded",
    "enforced_spend_limit_reached",
    "insufficient_quota",
    "quota_exceeded",
    "usage_limit_reached",
    "billing_hard_limit_reached",
    "credit_balance_too_low",
    "billing_not_active",
  ]);
  const quotaMessages = [
    "payment required",
    "insufficient quota",
    "quota exhausted",
    "quota has been exhausted",
    "quota is exhausted",
    "quota is depleted",
    "exceeded your current quota",
    "billing hard limit reached",
    "billing hard limit has been reached",
    "credit balance too low",
    "credit balance is too low",
    "out of credits",
  ];
  const inspect = (value: unknown, depth: number): "quota" | "credential" | undefined => {
    if (depth > 5 || !value) return;
    if (typeof value === "string") {
      const message = value.toLowerCase();
      if (
        quotaMessages.some(phrase => message.includes(phrase)) ||
        /(?:^|[.!?]\s)(?:your )?usage limit reached(?:[.!?]|$)/.test(message)
      )
        return "quota";
      return;
    }
    if (typeof value !== "object" || Array.isArray(value)) return;
    const record = value as Record<string, unknown>;
    for (const field of ["code", "error_code", "type"]) {
      const raw = record[field];
      if (typeof raw !== "string") continue;
      const code = raw.trim().toLowerCase().replaceAll(/[-:]/g, "_");
      if (quotaCodes.has(code)) return "quota";
      if (["invalid_api_key", "authentication_error", "invalid_token"].includes(code))
        return "credential";
    }
    return (
      inspect(record.message, depth + 1) ||
      inspect(record.error, depth + 1) ||
      inspect(record.details, depth + 1) ||
      inspect(record.detail, depth + 1)
    );
  };

  return inspect(payload, 0);
}

export function providerRetryDetails(text: string, now = Date.now()) {
  const result: { errorCode?: string; retrySeconds?: number } = {};
  let payload;
  try {
    payload = objectValue(JSON.parse(text));
  } catch {
    return result;
  }
  const error = objectValue(payload?.error);
  const code = error?.code || error?.type;
  if (typeof code === "string" && /^[a-zA-Z0-9_:-]{1,80}$/.test(code) && !/sk-/i.test(code))
    result.errorCode = code;
  const reset = Number(error?.resets_at);
  const seconds = Number(error?.resets_in_seconds ?? error?.retry_after ?? payload?.retry_after);
  const retry = Number.isFinite(reset) && reset > now / 1000 ? reset - now / 1000 : seconds;
  if (Number.isFinite(retry) && retry > 0) result.retrySeconds = Math.ceil(retry);

  return result;
}

export function routingErrorCode(value: unknown): string | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (typeof record.code === "string") return record.code.trim().toLowerCase();
  const nested = routingErrorCode(record.error);
  if (nested) return nested;
  if (typeof record.type === "string") return record.type.trim().toLowerCase();
  return undefined;
}

export function routingErrorMessage(value: unknown): string {
  if (!value || typeof value !== "object" || Array.isArray(value)) return "";
  const record = value as Record<string, unknown>;
  const own = typeof record.message === "string" ? record.message : "";
  return `${own} ${routingErrorMessage(record.error)}`.trim();
}

export function confirmedLimitError(code: string | undefined, message: string) {
  const normalizedCode = code?.replace(/[-:]/g, "_") || "";
  if (
    [
      "usage_limit_reached",
      "insufficient_quota",
      "quota_exceeded",
      "rate_limit_exceeded",
      "rate_limit_error",
      "too_many_requests",
      "requests_per_minute_exceeded",
    ].includes(normalizedCode)
  )
    return true;
  return (
    [
      "quota exceeded",
      "quota exhausted",
      "insufficient quota",
      "rate limit exceeded",
      "requests per minute",
      "request per minute",
      "too many requests",
      "weekly budget exceeded",
    ].some(phrase => message.includes(phrase)) ||
    /^(?:your )?usage limit reached(?:[.!?]|$)/.test(message)
  );
}
