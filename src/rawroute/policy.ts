import type { Protocol } from "./types";

type ComboMember = {
  modelId: string;
  reasoning?: { mode: string; effort?: string };
  serviceTier?: string;
  customPayload?: Record<string, unknown>;
};

export const standardReasoningEfforts = [
  "none",
  "auto",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;

export const comboCustomPayloadMaxBytes = 16 * 1024;
export const comboCustomPayloadMaxDepth = 12;
export const protectedComboPayloadFields = [
  "model",
  "messages",
  "input",
  "prompt",
  "stream",
  "stream_options",
] as const;

const protectedFields = new Set<string>(protectedComboPayloadFields);
const unsafeFields = new Set(["__proto__", "prototype", "constructor"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  // A structured clone can come from a different realm.
  return (
    prototype === null ||
    (Object.getPrototypeOf(prototype) === null && prototype.constructor?.name === "Object")
  );
}

function validateCustomValue(value: unknown, path: string[], depth: number) {
  if (depth > comboCustomPayloadMaxDepth)
    throw new Error(
      `Custom payload cannot be nested more than ${comboCustomPayloadMaxDepth} levels.`
    );
  if (Array.isArray(value)) {
    value.forEach((entry, index) =>
      validateCustomValue(entry, [...path, String(index)], depth + 1)
    );
    return;
  }
  if (!isPlainObject(value)) return;
  for (const [key, entry] of Object.entries(value)) {
    const entryPath = [...path, key];
    if (unsafeFields.has(key))
      throw new Error(`Custom payload field ${entryPath.join(".")} is not allowed.`);
    const protectedLocation = path.length === 0 || (path.length === 1 && path[0] === "extra_body");
    if (protectedLocation && protectedFields.has(key))
      throw new Error(`Custom payload cannot override ${entryPath.join(".")}.`);
    validateCustomValue(entry, entryPath, depth + 1);
  }
}

export function sortedJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortedJsonValue);
  if (!isPlainObject(value)) return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map(key => [key, sortedJsonValue(value[key])])
  );
}

export function normalizeComboCustomPayload(value: unknown) {
  if (value === undefined || value === null) return undefined;
  if (!isPlainObject(value)) throw new Error("Custom payload must be a JSON object.");
  validateCustomValue(value, [], 0);
  const normalized = sortedJsonValue(value) as Record<string, unknown>;
  if (!Object.keys(normalized).length) return undefined;
  if (new TextEncoder().encode(JSON.stringify(normalized)).byteLength > comboCustomPayloadMaxBytes)
    throw new Error("Custom payload cannot exceed 16 KB.");
  return normalized;
}

/** Validate model defaults before storing them or applying them to a request. */
export function normalizeModelDefaultPayload(value: unknown) {
  const validateJson = (entry: unknown): void => {
    if (
      entry === null ||
      typeof entry === "string" ||
      typeof entry === "boolean" ||
      (typeof entry === "number" && Number.isFinite(entry))
    )
      return;
    if (Array.isArray(entry)) {
      entry.forEach(validateJson);
      return;
    }
    if (!isPlainObject(entry)) throw new Error("Model defaults must contain only JSON values.");
    Object.values(entry).forEach(validateJson);
  };
  const payload = normalizeComboCustomPayload(value);
  if (value !== undefined) validateJson(value);
  if (!payload) return payload;
  const check = (object: Record<string, unknown>, path: string) => {
    for (const key of [
      "reasoning",
      "reasoning_effort",
      "thinking",
      "thinking_config",
      "service_tier",
      "speed",
    ]) {
      if (Object.hasOwn(object, key)) throw new Error(`Model defaults cannot set ${path}${key}.`);
    }
    for (const [key, field] of [
      ["output_config", "effort"],
      ["google", "thinking_config"],
      ["generationConfig", "thinkingConfig"],
    ] as const) {
      const nested = object[key];
      if (isPlainObject(nested) && Object.hasOwn(nested, field))
        throw new Error(`Model defaults cannot set ${path}${key}.${field}.`);
    }
  };
  check(payload, "");
  if (payload.extra_body !== undefined) {
    if (!isPlainObject(payload.extra_body) || Object.hasOwn(payload.extra_body, "extra_body"))
      throw new Error("Model defaults extra_body must be an object without another extra_body.");
    check(payload.extra_body, "extra_body.");
  }
  return payload;
}

export function mergeComboCustomPayload(
  payload: Record<string, unknown>,
  customPayload: Record<string, unknown> | undefined
) {
  if (!customPayload) return structuredClone(payload);
  const merge = (base: unknown, override: unknown): unknown => {
    if (!isPlainObject(base) || !isPlainObject(override)) return structuredClone(override);
    const next: Record<string, unknown> = structuredClone(base);
    for (const [key, value] of Object.entries(override)) next[key] = merge(next[key], value);
    return next;
  };
  return merge(payload, customPayload) as Record<string, unknown>;
}

export function cleanReasoningEffort(value: unknown) {
  if (typeof value !== "string") return undefined;
  const effort = value.trim().toLowerCase();
  return effort && effort.length <= 64 ? effort : undefined;
}

export function stripServiceTierFields(payload: Record<string, unknown>) {
  const next = structuredClone(payload);
  delete next.service_tier;
  delete next.speed;
  const extraBody = next.extra_body;
  if (extraBody && typeof extraBody === "object" && !Array.isArray(extraBody)) {
    delete (extraBody as Record<string, unknown>).service_tier;
    delete (extraBody as Record<string, unknown>).speed;
    if (!Object.keys(extraBody).length) delete next.extra_body;
  }
  return next;
}

export function stripReasoningFields(payload: Record<string, unknown>) {
  const next = structuredClone(payload);
  for (const key of ["reasoning", "reasoning_effort", "thinking", "thinking_config"])
    delete next[key];
  const outputConfig = next.output_config;
  if (outputConfig && typeof outputConfig === "object" && !Array.isArray(outputConfig)) {
    delete (outputConfig as Record<string, unknown>).effort;
    if (!Object.keys(outputConfig).length) delete next.output_config;
  }
  const google = next.google;
  if (google && typeof google === "object" && !Array.isArray(google))
    delete (google as Record<string, unknown>).thinking_config;
  const extraBody = next.extra_body;
  if (extraBody && typeof extraBody === "object" && !Array.isArray(extraBody)) {
    const extra = extraBody as Record<string, unknown>;
    delete extra.reasoning;
    delete extra.reasoning_effort;
    delete extra.thinking;
    delete extra.thinking_config;
    if (isPlainObject(extra.output_config)) delete extra.output_config.effort;
    if (isPlainObject(extra.generationConfig)) delete extra.generationConfig.thinkingConfig;
    const extraGoogle = extra.google;
    if (extraGoogle && typeof extraGoogle === "object" && !Array.isArray(extraGoogle))
      delete (extraGoogle as Record<string, unknown>).thinking_config;
  }
  const generationConfig = next.generationConfig;
  if (generationConfig && typeof generationConfig === "object" && !Array.isArray(generationConfig))
    delete (generationConfig as Record<string, unknown>).thinkingConfig;
  return next;
}

export function applyComboMemberPolicy(
  payload: Record<string, unknown>,
  member: ComboMember,
  modelTier?: string
): {
  payload: Record<string, unknown>;
  effort?: string;
  serviceTierOverride?: string;
  customPayload?: Record<string, unknown>;
  reasoningPolicy?: boolean;
} {
  let customPayload = normalizeComboCustomPayload(member.customPayload);
  let merged = mergeComboCustomPayload(payload, customPayload);
  const selected = member.serviceTier ?? "provider-default";
  const serviceTierOverride =
    selected === "provider-default"
      ? modelTier
      : selected === "inherit"
        ? undefined
        : selected.startsWith("tier:")
          ? selected.slice(5)
          : selected;
  if (serviceTierOverride) {
    merged = stripServiceTierFields(merged);
    if (customPayload) customPayload = stripServiceTierFields(customPayload);
  }
  const mode = member.reasoning?.mode || "provider-default";
  if (mode !== "override")
    return {
      payload: merged,
      ...(serviceTierOverride ? { serviceTierOverride } : {}),
      ...(customPayload ? { customPayload } : {}),
    };
  const next = stripReasoningFields(merged);
  const effort = cleanReasoningEffort(member.reasoning?.effort);
  if (!effort) throw new Error("Reasoning effort is required when override is enabled.");
  return {
    payload: next,
    effort,
    reasoningPolicy: true,
    ...(serviceTierOverride ? { serviceTierOverride } : {}),
    ...(customPayload ? { customPayload } : {}),
  };
}

export function applyReasoningOverride(
  payload: Record<string, unknown>,
  effort: string | undefined,
  protocol: Protocol
) {
  if (!effort) return structuredClone(payload);
  const reasoning = isPlainObject(payload.reasoning)
    ? structuredClone(payload.reasoning)
    : undefined;
  if (reasoning) delete reasoning.effort;
  const thinking = isPlainObject(payload.thinking) ? structuredClone(payload.thinking) : undefined;
  if (thinking) {
    delete thinking.type;
    delete thinking.budget_tokens;
  }
  const next = stripReasoningFields(payload);
  if (protocol === "openai-responses") return { ...next, reasoning: { ...reasoning, effort } };
  if (protocol === "openai-chat")
    return {
      ...next,
      ...(reasoning && Object.keys(reasoning).length ? { reasoning } : {}),
      reasoning_effort: effort,
    };

  if (effort === "none") return { ...next, thinking: { type: "disabled" } };
  if (effort === "auto") return { ...next, thinking: { ...thinking, type: "adaptive" } };
  const outputConfig =
    next.output_config &&
    typeof next.output_config === "object" &&
    !Array.isArray(next.output_config)
      ? (next.output_config as Record<string, unknown>)
      : {};
  return {
    ...next,
    thinking: { ...thinking, type: "adaptive" },
    // Anthropic's lowest adaptive effort is low.
    output_config: { ...outputConfig, effort: effort === "minimal" ? "low" : effort },
  };
}

export type ServiceTierProfile = "openai" | "anthropic";
/** Keep provider tier identifiers, not UI mode names, as the accounting key. */
export function normalizeServiceTier(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const tier = value.trim().toLowerCase();
  return /^[a-z][a-z0-9_-]{0,63}$/.test(tier) ? tier : undefined;
}

export function serviceTierProfile(protocol: Protocol): ServiceTierProfile {
  return protocol === "anthropic-messages" ? "anthropic" : "openai";
}

export function requestServiceTier(payload: Record<string, unknown>, profile: ServiceTierProfile) {
  const tier = normalizeServiceTier(profile === "anthropic" ? payload.speed : payload.service_tier);
  if (profile === "openai" && tier === "fast") return "priority";
  return tier === "standard" ? "default" : tier;
}

export function applyServiceTierOverride(
  payload: Record<string, unknown>,
  tier: string | undefined,
  protocol: Protocol
) {
  const next = { ...payload };
  if (!tier) return next;
  delete next.service_tier;
  delete next.speed;
  if (protocol === "anthropic-messages") next.speed = tier;
  else next.service_tier = tier === "fast" ? "priority" : tier;
  return next;
}

export type ReasoningEffort = (typeof standardReasoningEfforts)[number];
const supportedEfforts = new Set<string>(standardReasoningEfforts);

const reasoningEffortPaths: Record<Protocol, readonly (readonly string[])[]> = {
  "openai-responses": [["reasoning", "effort"], ["reasoning_effort"]],
  "openai-chat": [
    ["reasoning_effort"],
    ["reasoning", "effort"],
    ["output_config", "effort"],
    ["thinking", "effort"],
    ["thinking_config", "thinking_level"],
    ["google", "thinking_config", "thinking_level"],
    ["extra_body", "google", "thinking_config", "thinking_level"],
    ["generationConfig", "thinkingConfig", "thinkingLevel"],
  ],
  "anthropic-messages": [
    ["output_config", "effort"],
    ["thinking", "effort"],
    ["thinking_config", "thinking_level"],
    ["reasoning", "effort"],
    ["reasoning_effort"],
    ["google", "thinking_config", "thinking_level"],
    ["extra_body", "google", "thinking_config", "thinking_level"],
    ["generationConfig", "thinkingConfig", "thinkingLevel"],
  ],
};

/** Normalize to the reviewed effort vocabulary; custom and arbitrary values are never recorded. */
export function normalizeRequestReasoningEffort(value: unknown): ReasoningEffort | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase();
  return supportedEfforts.has(normalized) ? (normalized as ReasoningEffort) : undefined;
}

function pathValue(payload: Record<string, unknown>, path: readonly string[]) {
  let current: unknown = payload;
  for (const key of path) {
    if (
      current === null ||
      typeof current !== "object" ||
      Array.isArray(current) ||
      !Object.hasOwn(current, key)
    )
      return { present: false, value: undefined };
    current = (current as Record<string, unknown>)[key];
  }
  return { present: true, value: current };
}

/**
 * Paths are ordered from protocol-canonical to compatibility spellings. Repeated
 * aliases are accepted only when they agree; invalid or conflicting values are omitted.
 */
export function extractRequestReasoningEffort(
  payload: Record<string, unknown>,
  protocol: Protocol
): ReasoningEffort | undefined {
  let selected: ReasoningEffort | undefined;
  for (const path of reasoningEffortPaths[protocol]) {
    const candidate = pathValue(payload, path);
    if (!candidate.present) continue;
    const effort = normalizeRequestReasoningEffort(candidate.value);
    if (!effort || (selected !== undefined && effort !== selected)) return undefined;
    selected = effort;
  }
  return selected;
}

/** A validation probe must not inherit client-controlled choice or token counts. */
export function memberProbe(member: ComboMember, modelDraft: boolean, modelTier?: string) {
  const testCustomPayload = structuredClone(member.customPayload);
  if (testCustomPayload)
    for (const key of ["max_tokens", "max_completion_tokens", "max_output_tokens", "n"])
      delete testCustomPayload[key];
  const probe = {
    model: member.modelId,
    messages: [{ role: "user", content: "Reply with OK." }],
    max_completion_tokens: 8,
    stream: true,
  };
  const applied = applyComboMemberPolicy(
    probe,
    { ...member, customPayload: modelDraft ? undefined : testCustomPayload },
    modelTier
  );
  return {
    testCustomPayload,
    applied,
    body: new TextEncoder().encode(JSON.stringify(applied.payload)),
  };
}

/** Prefer the mapped effort while preserving omission for invalid or conflicting aliases. */
export function forwardedReasoningEffort(
  original: Record<string, unknown>,
  client: Protocol,
  forwarded: Record<string, unknown>,
  upstream: Protocol,
  override?: string
) {
  const requested = extractRequestReasoningEffort(original, client);
  if (
    !override &&
    !requested &&
    reasoningEffortPaths[client].some(path => pathValue(original, path).present)
  )
    return undefined;
  return extractRequestReasoningEffort(forwarded, upstream) ?? override ?? requested;
}
