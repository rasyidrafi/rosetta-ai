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
