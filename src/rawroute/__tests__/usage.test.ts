import { StreamUsage } from "../usage";

test("native accounting merges cumulative Messages input and cache counters before summing", () => {
  const stream = new StreamUsage("anthropic");
  const send = (value: object) => stream.observe({ event: "", data: JSON.stringify(value) });
  send({
    type: "message_start",
    message: { usage: { input_tokens: 10, output_tokens: 0, cache_read_input_tokens: 3 } },
  });
  send({ type: "message_delta", usage: { output_tokens: 1, cache_creation_input_tokens: 2 } });
  send({
    type: "message_delta",
    usage: { input_tokens: 10, output_tokens: 2, cache_read_input_tokens: null },
  });
  send({ type: "message_stop" });
  expect(stream.result(false)).toMatchObject({
    completedNormally: true,
    usage: { input: 15, cached: 3, cacheCreation: 2, output: 2 },
  });
});

test("a provider error remains failed even when followed by DONE", () => {
  const stream = new StreamUsage("openai", 1);
  stream.observe({ event: "", data: JSON.stringify({ error: { message: "failed" } }) });
  stream.observe({ event: "", data: "[DONE]" });
  expect(stream.result(false)).toMatchObject({ completedNormally: false, terminalEventSeen: true });
});
