import { objectValue, type Payload, type Protocol, type RosettaRoundTrip } from "./types";
import { isTerminalStreamEvent, type ParsedSseEvent } from "./stream";

export function decodePayload(body: Uint8Array | string): Payload | undefined {
  try {
    return objectValue(
      JSON.parse(typeof body === "string" ? body : new TextDecoder().decode(body))
    );
  } catch {
    return undefined;
  }
}

export function convertResponseBody(
  value: Payload | undefined,
  converter: RosettaRoundTrip
): Payload {
  if (!value) throw new Error("The provider returned a non-JSON response.");
  const result = objectValue(converter.convertResponse(value));
  if (!result) throw new Error("The converter did not produce a JSON response.");
  return result;
}

export function requestOutputLimit(payload: Record<string, unknown> | undefined) {
  for (const key of ["max_output_tokens", "max_completion_tokens", "max_tokens"]) {
    const value = payload?.[key];
    if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return value;
  }
  return undefined;
}

export function withPromptCacheKey(payload: Payload, key?: string): Payload {
  if (!key || Object.hasOwn(payload, "prompt_cache_key")) return payload;
  return { ...payload, prompt_cache_key: key };
}

export function codexPromptCacheKey(payload: Payload) {
  const key = payload.prompt_cache_key;
  return typeof key === "string" && /^[\x21-\x7e]{1,512}$/.test(key) ? key : undefined;
}

export function codexSessionHint(payload: Payload) {
  const metadata = objectValue(payload.metadata);
  const user = metadata?.user_id;
  const claudeSession =
    typeof user === "string" ? user.match(/_session_([\w-]+)$/)?.[1] : undefined;
  return [
    payload.session_id,
    payload.conversation_id,
    metadata?.session_id,
    metadata?.conversation_id,
    claudeSession,
  ]
    .find(
      (value): value is string => typeof value === "string" && !!value.trim() && value.length <= 512
    )
    ?.trim();
}

export function codexCacheHint(payload: Payload) {
  const input = payload.input;
  const content =
    typeof input === "string"
      ? input
      : Array.isArray(input)
        ? input.find(item => item?.role === "user")?.content
        : undefined;
  const root =
    typeof content === "string"
      ? content
      : Array.isArray(content)
        ? content.find(part => typeof part?.text === "string")?.text
        : undefined;
  if (!root) return undefined;
  const instructions =
    typeof payload.instructions === "string" ? payload.instructions.slice(0, 50) : "";
  return ["user", instructions, root];
}

export function responseIds(value: unknown, jsonRoot = false, limit = 4096) {
  const record = objectValue(value);
  if (!record) return [];
  const response = objectValue(record.response) || record;
  const ids: string[] = [];
  const add = (id: unknown) => {
    if (typeof id === "string" && id) ids.push(id);
  };
  if (
    jsonRoot ||
    Object.hasOwn(record, "response") ||
    (typeof record.type === "string" && record.type.startsWith("response."))
  )
    add(response.id);
  if (Array.isArray(response.output))
    for (const item of response.output.slice(0, limit)) add(objectValue(item)?.id);
  add(objectValue(record.item)?.id);
  add(record.item_id);
  add(record.response_id);
  return ids;
}

export function codexStreamReferences(event: ParsedSseEvent) {
  const parsed = decodePayload(event.data);
  if (!parsed) return {};
  const itemId = objectValue(parsed.item)?.id;
  const response = isTerminalStreamEvent(event.event, parsed)
    ? objectValue(parsed.response) || parsed
    : undefined;
  return { itemId: typeof itemId === "string" ? itemId : undefined, response };
}

export function responseReferences(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(responseReferences);
  const record = objectValue(value);
  if (!record) return [];
  const own = record.type === "item_reference" && typeof record.id === "string" ? [record.id] : [];
  return [...own, ...Object.values(record).flatMap(responseReferences)];
}

export function providerResponseReferenceIds(payload: Record<string, unknown>) {
  const ids = [
    ...(typeof payload.previous_response_id === "string" ? [payload.previous_response_id] : []),
    ...responseReferences(payload.input),
  ];
  return [...new Set(ids)];
}

function arrayLength(value: unknown) {
  return Array.isArray(value) ? value.length : 0;
}

export function requestItemCount(payload: Record<string, unknown>, protocol: Protocol) {
  const keys =
    protocol === "openai-responses" ? ["input", "messages"] : ["messages", "input", "contents"];
  for (const key of keys) {
    const value = payload[key];
    if (Array.isArray(value)) return value.length;
  }
  return protocol === "openai-responses" && typeof payload.input === "string" ? 1 : 0;
}

export function requestToolCount(payload: Record<string, unknown>) {
  // Preserve console-log precedence: direct declarations, then request and extra_body wrappers.
  // A zero is recorded only when one of those fields was explicitly an array.
  const directCounts = [payload.tools, payload.functions].filter(Array.isArray).map(arrayLength);
  const directCount = Math.max(0, ...directCounts);
  if (directCount) return directCount;
  let toolsDeclared = directCounts.length > 0;
  for (const key of ["request", "extra_body"]) {
    const nested = objectValue(payload[key]);
    if (!nested) continue;
    const nestedCounts = [nested.tools, nested.functions].filter(Array.isArray).map(arrayLength);
    toolsDeclared ||= nestedCounts.length > 0;
    const nestedCount = Math.max(0, ...nestedCounts);
    if (nestedCount) return nestedCount;
  }
  return toolsDeclared ? 0 : undefined;
}

export function codexResponseReferences(value: unknown) {
  const response = objectValue(objectValue(value)?.response) || objectValue(value);
  const itemIds: string[] = [];
  if (Array.isArray(response?.output))
    for (const output of response.output) {
      const id = objectValue(output)?.id;
      if (typeof id === "string" && id) itemIds.push(id);
    }
  return { responseId: typeof response?.id === "string" ? response.id : undefined, itemIds };
}

export function codexReferenceKeys(payload: Payload, namespace: string) {
  return [
    ...(typeof payload.previous_response_id === "string"
      ? ["response:" + namespace + ":" + payload.previous_response_id]
      : []),
    ...responseReferences(payload.input).map(id => "item:" + namespace + ":" + id),
  ];
}
