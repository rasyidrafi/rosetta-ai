import { z } from "zod";
import { objectValue, type Protocol } from "./types";
import { standardReasoningEfforts } from "./policy";
import masterData from "./models.json";

const effort = z.enum(standardReasoningEfforts);
const responsesRules = z
  .strictObject({
    systemRole: z.enum(["system", "developer"]).optional(),
    reasoningEffort: z
      .strictObject({ fallback: z.partialRecord(effort, effort).readonly() })
      .readonly()
      .optional(),
  })
  .readonly();

const models = z
  .record(
    z.string().min(1),
    z
      .strictObject({
        "openai-responses": responsesRules,
      })
      .readonly()
  )
  .readonly();

const hostname = z
  .string()
  .refine(value => !value.includes("*") && URL.parse(`https://${value}`)?.hostname === value, {
    message: "Expected a canonical URL hostname",
  });

const schema = z
  .strictObject({
    version: z.literal(1),
    models: models.optional(),
    providers: z.record(hostname, z.strictObject({ models }).readonly()).readonly(),
  })
  .readonly();

export function parseModelCompatibility(data: unknown) {
  return schema.parse(data);
}

const compatibility = parseModelCompatibility(masterData);

function ownValue<T>(record: Readonly<Record<string, T>> | undefined, key: string) {
  return record && Object.hasOwn(record, key) ? record[key] : undefined;
}

export function normalizeModelCompatibility(
  payload: Record<string, unknown>,
  target: { baseUrl?: string; model: string; protocol: Protocol },
  rules = compatibility
) {
  if (target.protocol !== "openai-responses") return payload;
  const host = target.baseUrl ? URL.parse(target.baseUrl)?.hostname : undefined;
  const provider = host ? ownValue(rules.providers, host) : undefined;
  const globalRules = ownValue(rules.models, target.model)?.[target.protocol];
  const providerRules = ownValue(provider?.models, target.model)?.[target.protocol];
  if (!globalRules && !providerRules) return payload;

  const effective = { ...globalRules, ...providerRules };
  let normalized = payload;
  if (effective.systemRole === "developer" && Array.isArray(payload.input)) {
    normalized = {
      ...normalized,
      input: payload.input.map((item: unknown) => {
        const message = objectValue(item);
        if (
          message?.role === "system" &&
          (!Object.hasOwn(message, "type") || message.type === "message")
        ) {
          return { ...message, role: "developer" };
        }
        return item;
      }),
    };
  }
  const reasoning = objectValue(payload.reasoning);
  const fallback =
    typeof reasoning?.effort === "string"
      ? ownValue(effective.reasoningEffort?.fallback, reasoning.effort)
      : undefined;
  if (fallback) {
    normalized = { ...normalized, reasoning: { ...reasoning, effort: fallback } };
  }
  return normalized;
}
