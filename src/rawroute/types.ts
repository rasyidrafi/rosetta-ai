export type Protocol = "openai-chat" | "openai-responses" | "anthropic-messages";
export type Payload = Record<string, unknown>;

export interface RosettaRoundTrip {
  convertRequest(value: Payload): unknown;
  convertResponse(value: Payload): unknown;
  convertStreamEvent?(value: Payload): unknown;
  convertStreamChunk?(value: Payload): unknown;
  flushTerminalEvents?(): unknown;
  finalizeStream?(): unknown;
}

export function objectValue(value: unknown): Payload | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Payload)
    : undefined;
}

export class ProtocolConversionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProtocolConversionError";
  }
}
