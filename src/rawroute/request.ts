import { ChatCompletionToMessagesConverter } from "../chat-completions/messages";
import { ChatCompletionToResponsesConverter } from "../chat-completions/responses";
import { MessagesToChatCompletionConverter } from "../messages/chat-completions";
import { MessagesToResponsesConverter } from "../messages/responses";
import { ResponsesToChatCompletionConverter } from "../responses/chat-completions";
import { ResponsesToMessagesConverter } from "../responses/messages";
import {
  objectValue,
  ProtocolConversionError,
  type Protocol,
  type RosettaRoundTrip,
  type Payload,
} from "./types";
import {
  applyServiceTierOverride,
  applyComboMemberPolicy,
  applyReasoningOverride,
  cleanReasoningEffort,
  stripReasoningFields,
  stripServiceTierFields,
  mergeComboCustomPayload,
} from "./policy";
import { normalizeModelCompatibility } from "./compatibility";
import { codexSessionHint, decodePayload, withPromptCacheKey } from "./payload";

export interface ProviderRequestOptions {
  upstreamModel: string;
  upstreamProtocol: Protocol;
  upstream?: { baseUrl?: string; codex?: boolean };
  reasoningEffort?: string;
  reasoningPolicy?: boolean;
  reasoningSummaries?: boolean;
  serviceTierOverride?: string;
  customPayload?: Payload;
  requestDefaults?: {
    reasoning?: { mode: string; effort?: string };
    payload?: Payload;
    serviceTier?: string;
  };
}

export interface PreparedProviderRequest {
  body: Uint8Array;
  payload: Payload;
  converter?: RosettaRoundTrip;
  stream: boolean;
  includeChatStreamUsage: boolean;
  chatChoiceCount?: number;
  codexSessionHint?: string;
}

function createConverter(client: Protocol, upstream: Protocol): RosettaRoundTrip | undefined {
  if (client === upstream) return undefined;
  if (client === "openai-chat" && upstream === "anthropic-messages")
    return new ChatCompletionToMessagesConverter() as unknown as RosettaRoundTrip;
  if (client === "openai-chat" && upstream === "openai-responses")
    return new ChatCompletionToResponsesConverter() as unknown as RosettaRoundTrip;
  if (client === "anthropic-messages" && upstream === "openai-chat")
    return new MessagesToChatCompletionConverter() as unknown as RosettaRoundTrip;
  if (client === "anthropic-messages" && upstream === "openai-responses")
    return new MessagesToResponsesConverter() as unknown as RosettaRoundTrip;
  if (client === "openai-responses" && upstream === "openai-chat")
    return new ResponsesToChatCompletionConverter() as unknown as RosettaRoundTrip;
  if (client === "openai-responses" && upstream === "anthropic-messages")
    return new ResponsesToMessagesConverter() as unknown as RosettaRoundTrip;
  return undefined;
}

const limitAliases = ["max_output_tokens", "max_completion_tokens", "max_tokens"] as const;

function limitKey(payload: Payload | undefined, protocol: Protocol) {
  if (!payload) return;
  const primary =
    protocol === "openai-responses"
      ? "max_output_tokens"
      : protocol === "openai-chat"
        ? "max_completion_tokens"
        : "max_tokens";
  if (Object.hasOwn(payload, primary)) return primary;
  return limitAliases.find(key => Object.hasOwn(payload, key));
}

/** Resolve aliases once per source, so a lower-priority spelling cannot survive a higher-priority override. */
function setLimit(
  payload: Payload,
  protocol: Protocol,
  source: Payload,
  key: (typeof limitAliases)[number]
) {
  const value = source[key];
  const target =
    protocol === "openai-responses"
      ? "max_output_tokens"
      : protocol === "anthropic-messages"
        ? "max_tokens"
        : key === "max_tokens" && !Object.hasOwn(payload, "max_completion_tokens")
          ? "max_tokens"
          : "max_completion_tokens";
  for (const name of limitAliases) delete payload[name];
  payload[target] = value;
}

function normalizeResponsesRequest(payload: Payload, override = false) {
  const reasoning = objectValue(payload.reasoning);
  if (!Object.hasOwn(payload, "reasoning") || (reasoning && !Object.hasOwn(reasoning, "effort"))) {
    const alias = payload.reasoning_effort;
    const effort = typeof alias === "string" ? alias.trim() : undefined;
    // A null override must clear any lower-priority effort during deep merge.
    if (override && alias === null) payload.reasoning = { ...reasoning, effort: null };
    else if (effort && effort.length <= 64) payload.reasoning = { ...reasoning, effort };
  }
  delete payload.reasoning_effort;
}

function finalizeMessagesThinking(payload: Payload) {
  const thinking = objectValue(payload.thinking);
  if (!thinking) return;
  if (thinking.type === "adaptive" || thinking.type === "disabled") {
    delete thinking.budget_tokens;
    return;
  }
  if (thinking.type !== "enabled") return;
  const budget = thinking.budget_tokens;
  const max = payload.max_tokens;
  if (
    typeof budget !== "number" ||
    !Number.isInteger(budget) ||
    budget < 1024 ||
    typeof max !== "number" ||
    budget >= max
  ) {
    throw new ProtocolConversionError(
      "Enabled thinking requires budget_tokens of at least 1024 and less than max_tokens."
    );
  }
}

function checkConversion(payload: Payload, client: Protocol, upstream: Protocol) {
  if (client === upstream) return;
  if (client === "openai-responses") {
    const reference =
      Array.isArray(payload.input) &&
      payload.input.some(item => objectValue(item)?.type === "item_reference");
    if (payload.previous_response_id != null || payload.conversation != null || reference)
      throw new ProtocolConversionError(
        "Responses continuation requires a Responses provider. The selected protocol cannot recover the referenced context."
      );
  }
  if (client === "openai-chat" && typeof payload.n === "number" && payload.n > 1)
    throw new ProtocolConversionError(
      "Multiple choices (n > 1) require a Chat Completions provider."
    );
  if (upstream === "openai-responses") {
    const key = client === "openai-chat" ? "stop" : "stop_sequences";
    const stop = payload[key];
    if ((typeof stop === "string" || Array.isArray(stop)) && stop.length)
      throw new ProtocolConversionError("The Responses protocol cannot preserve " + key + ".");
  }
}

function fillRequestDefaults(
  converted: Payload,
  clientPayload: Payload,
  client: Protocol,
  upstream: Protocol,
  defaults: Payload
) {
  // The converter may drop explicit nulls. Track client presence separately,
  // including protocol spellings that map to different upstream fields.
  const presence = structuredClone(clientPayload);
  const markMapped = (source: string, target: string) => {
    const sourcePath = source.split(".");
    let current: unknown = clientPayload;
    for (const [index, part] of sourcePath.entries()) {
      const object = objectValue(current);
      if (!object) {
        if (index > 0) break;
        return;
      }
      if (!Object.hasOwn(object, part)) return;
      current = object[part];
    }
    const parts = target.split(".");
    let object = presence;
    for (const part of parts.slice(0, -1)) {
      if (Object.hasOwn(object, part) && !objectValue(object[part])) return;
      object = (object[part] ??= {}) as Record<string, unknown>;
    }
    object[parts[parts.length - 1]!] = null;
  };
  if (upstream === "openai-responses") {
    for (const source of ["max_tokens", "max_completion_tokens"])
      markMapped(source, "max_output_tokens");
    if (client === "openai-chat") {
      markMapped("response_format", "text.format");
      markMapped("verbosity", "text.verbosity");
    } else if (client === "anthropic-messages") {
      markMapped("output_config.format", "text.format");
      markMapped("system", "instructions");
    }
    if (client === "anthropic-messages")
      markMapped("tool_choice.disable_parallel_tool_use", "parallel_tool_calls");
    if (client === "openai-chat") {
      markMapped("functions", "tools");
      markMapped("web_search_options", "tools");
      markMapped("function_call", "tool_choice");
      markMapped("top_logprobs", "include");
      if (
        Array.isArray(clientPayload.messages) &&
        clientPayload.messages.some(message =>
          ["system", "developer"].includes(String(objectValue(message)?.role))
        )
      )
        presence.instructions = null;
    }
  } else if (upstream === "openai-chat") {
    markMapped(
      client === "openai-responses" ? "max_output_tokens" : "max_tokens",
      "max_completion_tokens"
    );
    if (client === "anthropic-messages") markMapped("stop_sequences", "stop");
    if (client === "openai-responses") {
      markMapped("text.format", "response_format");
      markMapped("text.verbosity", "verbosity");
    } else if (client === "anthropic-messages")
      markMapped("output_config.format", "response_format");
    if (client === "anthropic-messages") {
      markMapped("metadata.user_id", "user");
      markMapped("tool_choice.disable_parallel_tool_use", "parallel_tool_calls");
    }
    if (client === "openai-responses") {
      markMapped("include", "top_logprobs");
      markMapped("tools", "web_search_options");
    }
    if (client === "anthropic-messages") markMapped("tools", "web_search_options");
  } else {
    for (const source of client === "openai-responses"
      ? ["max_output_tokens"]
      : ["max_tokens", "max_completion_tokens"])
      markMapped(source, "max_tokens");
    if (client === "openai-chat") markMapped("stop", "stop_sequences");
    if (client === "openai-chat") markMapped("response_format", "output_config.format");
    if (client === "openai-responses") markMapped("text.format", "output_config.format");
    if (client === "openai-chat") markMapped("user", "metadata.user_id");
    markMapped("parallel_tool_calls", "tool_choice");
    if (client === "openai-responses") markMapped("instructions", "system");
    if (client === "openai-chat") markMapped("web_search_options", "tools");
    const messages = client === "openai-chat" ? clientPayload.messages : clientPayload.input;
    if (
      Array.isArray(messages) &&
      messages.some(message => {
        const item = objectValue(message);
        return (
          (item?.role === "system" || item?.role === "developer") &&
          (client === "openai-chat" || !item.type || item.type === "message")
        );
      })
    )
      presence.system = null;
  }
  const fillAbsent = (
    base: Record<string, unknown>,
    defaults: Record<string, unknown>,
    present: Record<string, unknown>
  ) => {
    for (const [key, value] of Object.entries(defaults)) {
      const nested = objectValue(value);
      const clientNested = objectValue(present[key]);
      if (Object.hasOwn(present, key) && !clientNested) continue;
      if (!Object.hasOwn(base, key) && !clientNested) base[key] = structuredClone(value);
      else if (nested) {
        const existing = objectValue(base[key]);
        if (existing) fillAbsent(existing, nested, clientNested || {});
        else if (!Object.hasOwn(base, key)) {
          const added: Record<string, unknown> = {};
          fillAbsent(added, nested, clientNested || {});
          if (Object.keys(added).length) base[key] = added;
        }
      }
    }
  };

  fillAbsent(converted, defaults, presence);
}

const hasReasoning = (value: Record<string, unknown>): boolean => {
  if (
    ["reasoning", "reasoning_effort", "thinking", "thinking_config"].some(key =>
      Object.hasOwn(value, key)
    )
  )
    return true;
  if (
    Object.hasOwn(objectValue(value.output_config) || {}, "effort") ||
    Object.hasOwn(objectValue(value.google) || {}, "thinking_config") ||
    Object.hasOwn(objectValue(value.generationConfig) || {}, "thinkingConfig")
  )
    return true;
  const extra = objectValue(value.extra_body);
  return extra ? hasReasoning(extra) : false;
};

export function prepareProviderRequest(
  body: Uint8Array,
  resolved: ProviderRequestOptions,
  client: Protocol,
  sessionCacheKey?: string
): PreparedProviderRequest {
  const payload = decodePayload(body);
  if (!payload) throw new ProtocolConversionError("Request body must be a JSON object.");
  const upstream = resolved.upstreamProtocol;
  const forcedModelEffort =
    !resolved.reasoningPolicy && resolved.requestDefaults?.reasoning?.mode === "override"
      ? resolved.requestDefaults.reasoning.effort
      : undefined;
  const custom = resolved.customPayload ? { ...resolved.customPayload } : undefined;
  // Normalize combo aliases as a separate layer so the client cannot shadow them.
  if (custom) normalizeResponsesRequest(custom, true);
  const customEffort = objectValue(custom?.reasoning)?.effort;
  const customThinking = upstream === "anthropic-messages" && objectValue(custom?.thinking)?.type;
  const tierPayload = resolved.serviceTierOverride ? stripServiceTierFields(payload) : payload;
  const replaceReasoning =
    (forcedModelEffort || resolved.reasoningEffort || customThinking) && client !== upstream;
  const clientPayload = replaceReasoning ? stripReasoningFields(tierPayload) : tierPayload;
  const converter = createConverter(client, upstream);

  checkConversion(clientPayload, client, upstream);
  const defaults = resolved.requestDefaults?.payload;
  const customKey = limitKey(custom, upstream);
  const clientKey = limitKey(clientPayload, client);
  const defaultKey = limitKey(defaults, upstream);
  const normalizedClientPayload = { ...clientPayload };
  if (customKey) setLimit(normalizedClientPayload, client, custom!, customKey);
  else if (clientKey) setLimit(normalizedClientPayload, client, clientPayload, clientKey);
  else if (defaultKey) setLimit(normalizedClientPayload, client, defaults!, defaultKey);
  if (client === "openai-responses") normalizeResponsesRequest(normalizedClientPayload);
  if (client !== upstream && !replaceReasoning && customEffort !== undefined) {
    if (client === "openai-responses")
      normalizedClientPayload.reasoning = {
        ...objectValue(normalizedClientPayload.reasoning),
        effort: customEffort,
      };
    if (client === "openai-chat") normalizedClientPayload.reasoning_effort = customEffort;
  }
  let converted: Record<string, unknown>;
  // Decoding already gave this attempt its own payload. Defaults need a
  // separate client snapshot to distinguish absent fields from explicit nulls.
  if (!converter)
    converted = defaults ? structuredClone(normalizedClientPayload) : normalizedClientPayload;
  else {
    try {
      const result = objectValue(converter.convertRequest(normalizedClientPayload));
      if (!result) throw new Error("The converter did not produce a JSON request.");
      converted = result;
    } catch (error) {
      if (error instanceof ProtocolConversionError) throw error;
      throw new ProtocolConversionError(
        error instanceof Error
          ? error.message
          : "This request cannot be converted to the selected provider protocol."
      );
    }
  }

  if (defaults) {
    const otherDefaults = { ...defaults };
    for (const key of limitAliases) delete otherDefaults[key];
    fillRequestDefaults(converted, clientPayload, client, upstream, otherDefaults);
  }
  const defaultReasoning = resolved.requestDefaults?.reasoning;
  const useDefaultReasoning =
    !resolved.reasoningPolicy && !hasReasoning(clientPayload) && !hasReasoning(converted);
  // Keep converter-owned state isolated, but avoid cloning a private native
  // request for absent combo and reasoning overrides.
  if (converter || custom) {
    converted = mergeComboCustomPayload(
      converted,
      upstream === "openai-chat" ? resolved.customPayload : custom
    );
  }
  if (upstream === "anthropic-messages" && custom) {
    // Cross-protocol converters already consumed the OpenAI effort. On a native
    // Messages request, translate that combo alias using the usual adaptive policy.
    if (
      client === upstream &&
      !customThinking &&
      objectValue(custom.output_config)?.effort === undefined
    ) {
      if (customEffort === null) {
        const config = objectValue(converted.output_config);
        if (config) delete config.effort;
      } else if (customEffort !== undefined) {
        converted = applyReasoningOverride(converted, cleanReasoningEffort(customEffort), upstream);
      }
    }
    delete converted.reasoning;
    delete converted.reasoning_effort;
  }
  if (forcedModelEffort) converted = applyReasoningOverride(converted, forcedModelEffort, upstream);
  if (resolved.reasoningEffort)
    converted = applyReasoningOverride(converted, resolved.reasoningEffort, upstream);
  if (resolved.serviceTierOverride)
    converted = applyServiceTierOverride(converted, resolved.serviceTierOverride, upstream);
  converted.model = resolved.upstreamModel;

  if (customKey) setLimit(converted, upstream, custom!, customKey);
  else {
    const limit = limitKey(converted, upstream);
    if (limit) setLimit(converted, upstream, converted, limit);
  }
  if (upstream === "openai-responses") normalizeResponsesRequest(converted);
  if (
    upstream === "anthropic-messages" &&
    (client !== upstream || customKey || custom?.thinking !== undefined || defaultKey)
  )
    finalizeMessagesThinking(converted);
  // Provider opt-in for thinking summaries; explicit request, model, or combo
  // reasoning settings always win over the provider default.
  if (
    upstream === "openai-responses" &&
    resolved.reasoningSummaries &&
    !resolved.reasoningPolicy &&
    !(useDefaultReasoning && defaultReasoning?.mode === "provider-default") &&
    !Object.hasOwn(converted, "reasoning") &&
    !hasReasoning(clientPayload)
  ) {
    converted.reasoning = { summary: "auto" };
  }
  if (upstream === "openai-chat" && converted.stream === true) {
    converted.stream_options = { ...objectValue(converted.stream_options), include_usage: true };
  }
  converted = normalizeModelCompatibility(converted, {
    baseUrl: resolved.upstream?.baseUrl,
    model: resolved.upstreamModel,
    protocol: upstream,
  });

  if (client !== "anthropic-messages" && !Object.hasOwn(payload, "prompt_cache_key"))
    converted = withPromptCacheKey(converted, sessionCacheKey);
  let sessionHint: string | undefined;
  if (resolved.upstream?.codex) {
    // Codex rejects these fields even when they came from a default or a combo.
    // Derive session affinity before filtering metadata from the wire.
    sessionHint = codexSessionHint(converted) ?? codexSessionHint(payload);
    delete converted.metadata;
    delete converted.temperature;
    if (converted.service_tier === "auto") delete converted.service_tier;
  }
  const includeChatStreamUsage =
    client === "openai-chat" &&
    payload.stream === true &&
    objectValue(payload.stream_options)?.include_usage === true;
  const chatChoiceCount =
    upstream === "openai-chat"
      ? typeof converted.n === "number" && Number.isInteger(converted.n) && converted.n >= 1
        ? converted.n
        : 1
      : undefined;

  return {
    body: new TextEncoder().encode(JSON.stringify(converted)),
    payload: converted,
    converter,
    stream: converted.stream === true,
    includeChatStreamUsage,
    chatChoiceCount,
    codexSessionHint: sessionHint,
  };
}

export function comboMemberRequest(
  payload: Payload,
  member: Parameters<typeof applyComboMemberPolicy>[1],
  modelTier?: string
) {
  const applied = applyComboMemberPolicy(payload, member, modelTier);
  return { ...applied, body: JSON.stringify({ ...applied.payload, model: member.modelId }) };
}
