import { objectValue, type Payload } from "./types";
import { normalizeServiceTier, type ServiceTierProfile } from "./policy";
import { decodePayload } from "./payload";
import { StreamCompletion, type ParsedSseEvent } from "./stream";
export interface UsageMetrics {
  input?: number;
  output?: number;
  cached?: number;
  cacheCreation?: number;
  effectiveServiceTier?: string;
}

function numericValue(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function firstNumberEntry(record: Record<string, unknown> | undefined, keys: string[]) {
  for (const key of keys) {
    const value = numericValue(record?.[key]);
    if (value !== undefined) return { key, value };
  }
  return undefined;
}

function firstNumber(record: Record<string, unknown> | undefined, keys: string[]) {
  return firstNumberEntry(record, keys)?.value;
}

export function mergeUsage(current: UsageMetrics | undefined, next: UsageMetrics | undefined) {
  if (!next) return current;
  return {
    ...(current || {}),
    ...(next.input !== undefined ? { input: next.input } : {}),
    ...(next.output !== undefined ? { output: next.output } : {}),
    ...(next.cached !== undefined ? { cached: next.cached } : {}),
    ...(next.cacheCreation !== undefined ? { cacheCreation: next.cacheCreation } : {}),
    ...(next.effectiveServiceTier !== undefined
      ? { effectiveServiceTier: next.effectiveServiceTier }
      : {}),
  };
}

export function extractUsageMetrics(
  payload: Record<string, unknown>,
  profile: ServiceTierProfile = "openai"
): UsageMetrics | undefined {
  const response = objectValue(payload.response) || payload;
  const message = objectValue(payload.message);
  const meta = objectValue(payload.meta);
  const metadata = objectValue(payload.metadata);
  const sources = [
    objectValue(response.usage),
    // Some Responses-compatible gateways attach usage beside the response
    // envelope (for example: { response: {...}, usage: {...} }). Keep this
    // fallback even when payload.response exists.
    objectValue(payload.usage),
    objectValue(message?.usage),
    objectValue(meta?.billed_units),
    objectValue(response.usageMetadata),
    objectValue(response.usage_metadata),
    objectValue(payload.metrics),
    objectValue(metadata?.usage),
    objectValue(payload["amazon-bedrock-invocationMetrics"]),
  ].filter((source): source is Record<string, unknown> => Boolean(source));

  const reported = normalizeServiceTier(
    profile === "anthropic"
      ? (objectValue(response.usage)?.speed ??
          objectValue(payload.usage)?.speed ??
          objectValue(message?.usage)?.speed)
      : (response.service_tier ?? payload.service_tier ?? objectValue(response.usage)?.service_tier)
  );
  const effectiveServiceTier =
    reported === "standard"
      ? "default"
      : profile === "openai" && reported === "fast"
        ? "priority"
        : reported;
  let result: UsageMetrics | undefined = effectiveServiceTier
    ? { effectiveServiceTier }
    : undefined;
  for (const source of sources) {
    const selectedInput = firstNumberEntry(source, [
      "input_tokens",
      "prompt_tokens",
      "inputTokens",
      "promptTokenCount",
      "inputTokenCount",
      "input_token_count",
    ]);
    let input = selectedInput?.value;
    const output = firstNumber(source, [
      "output_tokens",
      "completion_tokens",
      "outputTokens",
      "candidatesTokenCount",
      "outputTokenCount",
      "output_token_count",
    ]);
    const inputDetails =
      objectValue(source.input_tokens_details) || objectValue(source.prompt_tokens_details);
    const cached =
      firstNumber(inputDetails, [
        "cached_tokens",
        "cachedTokens",
        "cache_read_tokens",
        "cacheReadTokens",
      ]) ??
      firstNumber(source, [
        "cache_read_input_tokens",
        "cacheReadInputTokens",
        "cacheReadInputTokenCount",
        "cached_content_token_count",
        "cachedContentTokenCount",
        "prompt_cache_hit_tokens",
        "cache_read_tokens",
        "cached_tokens",
        "cachedTokens",
        "input_cached_tokens",
      ]);
    const cacheCreation =
      firstNumber(inputDetails, [
        "cache_write_tokens",
        "cacheWriteTokens",
        "cache_creation_input_tokens",
      ]) ??
      firstNumber(source, [
        "cache_creation_input_tokens",
        "cacheCreationInputTokens",
        "cache_write_tokens",
        "cacheWriteInputTokens",
      ]);
    const anthropicCacheRead = firstNumber(source, [
      "cache_read_input_tokens",
      "cacheReadInputTokens",
    ]);
    const anthropicCacheCreation = firstNumber(source, [
      "cache_creation_input_tokens",
      "cacheCreationInputTokens",
    ]);
    // Anthropic input_tokens excludes cached input, but OpenAI Chat prompt_tokens
    // already includes it. Only an exclusive input alias needs the cache added.
    if (
      input !== undefined &&
      selectedInput?.key !== "prompt_tokens" &&
      (anthropicCacheRead !== undefined || anthropicCacheCreation !== undefined)
    ) {
      input += (anthropicCacheRead || 0) + (anthropicCacheCreation || 0);
    }
    const extracted = {
      ...(input !== undefined ? { input } : {}),
      ...(output !== undefined ? { output } : {}),
      ...(cached !== undefined ? { cached } : {}),
      ...(cacheCreation !== undefined ? { cacheCreation } : {}),
    };
    if (
      input !== undefined ||
      output !== undefined ||
      cached !== undefined ||
      cacheCreation !== undefined
    ) {
      result = mergeUsage(result, extracted);
    }
  }
  return result;
}

/** Read the same native JSON for conversion and accounting, even with a mislabeled media type. */
export function parseProviderResponse(body: Uint8Array, profile: ServiceTierProfile) {
  const payload = decodePayload(body);
  return { payload, usage: payload && extractUsageMetrics(payload, profile) };
}

/** Combine cumulative Messages counters before computing inclusive input. */
export class StreamUsage {
  readonly completion: StreamCompletion;
  private messageUsage: Payload = {};
  usage?: UsageMetrics;
  private malformed = false;
  constructor(
    private readonly profile: ServiceTierProfile,
    chatChoiceCount?: number
  ) {
    this.completion = new StreamCompletion(chatChoiceCount);
  }
  observe(event: ParsedSseEvent) {
    if (!event.data.trim()) return;
    let parsed: Payload | undefined;
    try {
      parsed = this.completion.observe(event);
    } catch {
      this.malformed = true;
      return;
    }
    if (!parsed) return;
    if (this.profile === "anthropic") {
      const incoming = objectValue(objectValue(parsed.message)?.usage) ?? objectValue(parsed.usage);
      if (incoming) {
        for (const [key, value] of Object.entries(incoming))
          if (value != null) this.messageUsage[key] = value;
        parsed = { ...parsed, usage: this.messageUsage };
      }
    }
    this.usage = mergeUsage(this.usage, extractUsageMetrics(parsed, this.profile));
  }
  result(readFailed: boolean) {
    return {
      usage: this.usage,
      completedNormally: this.completion.completedNormally(!readFailed && !this.malformed),
      terminalEventSeen: this.completion.terminalEventSeen,
    };
  }
}
