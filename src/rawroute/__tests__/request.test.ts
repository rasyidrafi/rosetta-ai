import { prepareProviderRequest, type ProviderRequestOptions } from "../request";
import { applyComboMemberPolicy, applyReasoningOverride } from "../policy";
import { ProtocolConversionError, type Payload, type Protocol } from "../types";

const C = "openai-chat",
  R = "openai-responses",
  M = "anthropic-messages";
const protocols = [C, R, M] as const;
const messages = [{ role: "user", content: "hello" }];

function prepare(
  client: Protocol,
  upstream: Protocol,
  fields: Payload = {},
  options: Partial<ProviderRequestOptions> = {}
) {
  const payload = {
    model: "client",
    ...(client === R ? { input: "hello" } : { messages }),
    ...fields,
  };
  const result = prepareProviderRequest(
    new TextEncoder().encode(JSON.stringify(payload)),
    { upstreamModel: "provider", upstreamProtocol: upstream, ...options },
    client
  );
  expect(JSON.parse(new TextDecoder().decode(result.body))).toEqual(result.payload);
  return result;
}

describe("Rawroute request preparation", () => {
  it("isolates native retries and preserves the original stream usage preference", () => {
    const body = new TextEncoder().encode(
      JSON.stringify({
        model: "client",
        messages,
        stream: true,
        stream_options: { include_usage: false },
      })
    );
    const options = { upstreamModel: "provider", upstreamProtocol: C } as const;
    const first = prepareProviderRequest(body, options, C);
    expect(first.includeChatStreamUsage).toBe(false);
    expect(first.payload.stream_options).toEqual({ include_usage: true });
    (first.payload.messages as typeof messages)[0].content = "changed";
    const second = prepareProviderRequest(body, options, C);
    expect(second.payload.messages).toEqual(messages);
    expect(second.body).toEqual(first.body);
  });

  for (const client of protocols) {
    it(client + " filters only Codex wire fields after defaults and overrides", () => {
      const meta = {
        metadata: { user_id: "client_session_123" },
        temperature: 0.7,
        service_tier: "auto",
      };
      const options = {
        upstream: { codex: true },
        requestDefaults: {
          payload: { metadata: { user_id: "default_session_999" }, temperature: 0.8 },
        },
      };
      for (const request of [
        prepare(client, R, meta, options),
        prepare(client, R, {}, { ...options, customPayload: meta }),
        prepare(client, R, {}, { ...options, serviceTierOverride: "auto" }),
      ]) {
        expect(request.payload).not.toHaveProperty("metadata");
        expect(request.payload).not.toHaveProperty("temperature");
        expect(request.payload).not.toHaveProperty("service_tier");
        expect(request.codexSessionHint).toMatch(/^(123|999)$/);
      }
      expect(prepare(client, R, meta).payload).toMatchObject(meta);
    });

    for (const target of protocols) {
      it(
        client + " to " + target + " leaves a single output limit and honors explicit precedence",
        () => {
          const prior = client === R ? { max_output_tokens: 16 } : { max_tokens: 16 };
          const { payload, customPayload } = applyComboMemberPolicy(prior, {
            modelId: "model",
            customPayload: { max_tokens: 999 },
          });
          const { payload: result } = prepare(client, target, payload, {
            customPayload,
            requestDefaults: { payload: { max_completion_tokens: 42 } },
          });
          const limits = ["max_tokens", "max_completion_tokens", "max_output_tokens"].filter(k =>
            Object.hasOwn(result, k)
          );
          expect(limits).toHaveLength(1);
          expect(result[limits[0]]).toBe(999);
          const explicit = prepare(client, target, prior, {
            requestDefaults: { payload: { max_tokens: 42 } },
          }).payload;
          expect(explicit.model).toBe("provider");
          expect(
            explicit.max_output_tokens ?? explicit.max_completion_tokens ?? explicit.max_tokens
          ).toBe(16);
          const request = prepare(
            client,
            target,
            {},
            { requestDefaults: { payload: { max_tokens: 42 } } }
          ).payload;
          expect(
            request.max_output_tokens ?? request.max_completion_tokens ?? request.max_tokens
          ).toBe(42);
        }
      );
    }
  }

  it("retains supported Codex options and derives the session hint before filtering", () => {
    const fields = {
      metadata: { session_id: "session" },
      service_tier: "priority",
      reasoning: { effort: "high" },
      include: ["reasoning.encrypted_content"],
      tools: [{ type: "function", name: "lookup", strict: null, parameters: { type: "object" } }],
    };
    const { payload, codexSessionHint } = prepare(R, R, fields, { upstream: { codex: true } });
    expect(codexSessionHint).toBe("session");
    expect(payload).toMatchObject({
      reasoning: fields.reasoning,
      include: fields.include,
      tools: fields.tools,
      service_tier: "priority",
    });
    expect(payload).not.toHaveProperty("metadata");
  });

  it.each([
    { previous_response_id: "resp_1" },
    { conversation: "conv_1" },
    { input: [{ type: "item_reference", id: "msg_1" }] },
  ])("requires a Responses target for %j", fields => {
    for (const target of [C, M] as const)
      expect(() => prepare(R, target, fields)).toThrow(/continuation/);
    expect(prepare(R, R, fields).payload).toMatchObject(fields);
  });

  it("does not silently discard multiple choices, stop conditions, or impossible thinking budgets", () => {
    for (const target of [M, R] as const)
      expect(() => prepare(C, target, { n: 2 })).toThrow(ProtocolConversionError);
    expect(() => prepare(C, R, { stop: "END" })).toThrow(/stop/);
    expect(() => prepare(M, R, { stop_sequences: ["END"] })).toThrow(/stop_sequences/);
    expect(prepare(C, M, { stop: "END" }).payload.stop_sequences).toEqual(["END"]);
    expect(prepare(C, C, { n: 2 }).chatChoiceCount).toBe(2);
    expect(() => prepare(C, M, { reasoning_effort: "high", max_tokens: 16 })).toThrow(
      ProtocolConversionError
    );
    expect(() => prepare(R, M, { reasoning: { effort: "high" }, max_output_tokens: 16 })).toThrow(
      ProtocolConversionError
    );
    expect(
      prepare(
        C,
        M,
        { reasoning_effort: "high", max_tokens: 16 },
        { reasoningPolicy: true, reasoningEffort: "auto" }
      ).payload.thinking
    ).toEqual({ type: "adaptive" });
  });

  it("validates the final Messages thinking budget after combo overrides", () => {
    const thinking = { type: "enabled", budget_tokens: 2048 };
    expect(() =>
      prepare(M, M, { max_tokens: 4096, thinking }, { customPayload: { max_output_tokens: 16 } })
    ).toThrow(/budget_tokens/);
    expect(() =>
      prepare(
        C,
        M,
        { max_tokens: 16 },
        { customPayload: { thinking: { type: "enabled", budget_tokens: 1024 } } }
      )
    ).toThrow(/budget_tokens/);
    expect(
      prepare(
        C,
        M,
        { max_tokens: 16, reasoning_effort: "high" },
        { customPayload: { thinking: { type: "disabled" } } }
      ).payload.thinking
    ).toEqual({ type: "disabled" });
    expect(
      prepare(
        M,
        M,
        { max_tokens: 4096, thinking },
        { customPayload: { thinking: { type: "adaptive" } } }
      ).payload.thinking
    ).toEqual({ type: "adaptive" });
  });

  it("validates partial combo updates to a native Messages budget", () => {
    const { payload, customPayload } = applyComboMemberPolicy(
      { max_tokens: 2048, thinking: { type: "enabled", budget_tokens: 1024 } },
      { modelId: "model", customPayload: { thinking: { budget_tokens: 4096 } } }
    );
    expect(() => prepare(M, M, payload, { customPayload })).toThrow(/budget_tokens/);
  });

  it("applies an explicit null combo effort without losing other Responses settings", () => {
    const { payload, customPayload } = applyComboMemberPolicy(
      { reasoning: { effort: "low", summary: "auto" } },
      { modelId: "model", customPayload: { reasoning_effort: null } }
    );
    const result = prepare(R, R, payload, { customPayload }).payload;
    expect(result.reasoning).toEqual({ effort: null, summary: "auto" });
    expect(result).not.toHaveProperty("reasoning_effort");
  });

  it.each([C, R] as const)("consumes %s combo effort once when targeting Messages", client => {
    const { payload, customPayload } = applyComboMemberPolicy(
      client === R
        ? { max_output_tokens: 4096, reasoning: { effort: "low" } }
        : { max_tokens: 4096, reasoning_effort: "low" },
      { modelId: "model", customPayload: { reasoning_effort: "high" } }
    );
    const result = prepare(client, M, payload, { customPayload }).payload;
    expect(result.thinking).toEqual({
      type: "enabled",
      budget_tokens: client === R ? 3276 : 4095,
    });
    expect(result).not.toHaveProperty("reasoning_effort");
    expect(result).not.toHaveProperty("reasoning");
  });

  it("lets a combo reasoning alias win over client effort but keeps the summary", () => {
    const client = { reasoning: { effort: "low", summary: "auto" } };
    const { payload, customPayload } = applyComboMemberPolicy(client, {
      modelId: "model",
      customPayload: { reasoning_effort: "high" },
    });
    const result = prepare(R, R, payload, { customPayload }).payload;
    expect(result.reasoning).toEqual({ effort: "high", summary: "auto" });
    expect(result).not.toHaveProperty("reasoning_effort");
    expect(
      prepare(R, R, payload, { customPayload, reasoningEffort: "medium" }).payload.reasoning
    ).toEqual({ effort: "medium", summary: "auto" });
  });

  it.each(["high", null])("resolves a combo alias %s beside a reasoning summary", effort => {
    const { payload, customPayload } = applyComboMemberPolicy(
      { max_output_tokens: 4096, reasoning: { effort: "low" } },
      {
        modelId: "model",
        customPayload: { reasoning: { summary: "auto" }, reasoning_effort: effort },
      }
    );
    expect(prepare(R, R, payload, { customPayload }).payload.reasoning).toEqual({
      summary: "auto",
      effort,
    });
    const result = prepare(R, M, payload, { customPayload }).payload;
    expect(result.thinking).toEqual(
      effort === null ? undefined : { type: "enabled", budget_tokens: 3276 }
    );
    expect(result).not.toHaveProperty("reasoning");
    expect(result).not.toHaveProperty("reasoning_effort");
  });

  it.each([
    ["minimal", "low"],
    ["low", "low"],
    ["medium", "medium"],
    ["high", "high"],
    ["xhigh", "xhigh"],
    ["max", "max"],
  ])("translates %s to a supported native Messages effort", (effort, expected) => {
    const { payload, customPayload } = applyComboMemberPolicy(
      { max_tokens: 4096 },
      { modelId: "model", customPayload: { reasoning_effort: effort } }
    );
    const result = prepare(M, M, payload, { customPayload }).payload;
    expect(result).toMatchObject({
      thinking: { type: "adaptive" },
      output_config: { effort: expected },
    });
    expect(
      prepare(M, M, { max_tokens: 4096 }, { reasoningEffort: effort }).payload.output_config
    ).toMatchObject({ effort: expected });
    expect(result).not.toHaveProperty("reasoning_effort");
    expect(result).not.toHaveProperty("reasoning");
  });

  it("does not carry a stale enabled budget into an adaptive override", () => {
    const input = {
      thinking: { type: "enabled", budget_tokens: 1024 },
      output_config: { effort: "high", format: { type: "json_schema" } },
    };
    expect(applyReasoningOverride(input, "auto", M)).toEqual({
      thinking: { type: "adaptive" },
      output_config: { format: input.output_config.format },
    });
  });
});
