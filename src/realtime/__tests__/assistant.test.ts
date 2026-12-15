import { createRealtimeAssistant } from "../assistant";
import type { Frame } from "../live";
const call = (name: string, id: string, args: string): Frame => ({ type: "response.function_call_arguments.done", name, call_id: id, arguments: args });

test("dispatches once and sends progress and result", async () => {
  const sent: Frame[] = [];
  const delegate = jest.fn(async (_args, context) => { await context.progress("working"); return "finished"; });
  const assistant = createRealtimeAssistant({ send: e => { sent.push(e); }, delegate_task: delegate });
  await assistant.handle(call("delegate_task", "a", '{"task":"hello"}'));
  await assistant.handle(call("delegate_task", "a", '{}'));
  expect(delegate).toHaveBeenCalledTimes(1);
  expect(sent).toEqual([{ type: "delegation.progress", call_id: "a", text: "working" }, { type: "conversation.item.create", item: { type: "function_call_output", call_id: "a", output: "finished" } }]);
});

test("cancellation suppresses late results and invalid arguments return a failure", async () => {
  const sent: Frame[] = [];
  let resolve!: (value: unknown) => void;
  let signal!: AbortSignal;
  const assistant = createRealtimeAssistant({ send: e => { sent.push(e); }, computer_action: async (_args, ctx) => { signal = ctx.signal; return new Promise(r => { resolve = r; }); } });
  const pending = assistant.handle(call("computer_action", "one", '{"action":{}}'));
  await assistant.handle({ type: "computer.cancelled", call_id: "one" });
  expect(signal.aborted).toBe(true);
  resolve({ status: "succeeded" });
  await pending;
  await assistant.handle(call("computer_action", "two", 'bad json'));
  expect(sent).toHaveLength(1);
  expect(JSON.parse((sent[0].item as Frame).output as string)).toMatchObject({ status: "failed", code: "error" });
});

test("tracks partial and final transcripts and bounds handover history", async () => {
  const updates: unknown[] = [];
  const assistant = createRealtimeAssistant({ send: () => {}, onTranscript: t => updates.push(t) });
  await assistant.handle({ type: "conversation.item.input_audio_transcription.delta", item_id: "u", delta: "hel" });
  await assistant.handle({ type: "conversation.item.input_audio_transcription.completed", item_id: "u", transcript: "hello" });
  await assistant.handle({ type: "response.output_audio_transcript.delta", item_id: "a", delta: "wor" });
  await assistant.handle({ type: "response.output_audio_transcript.done", item_id: "a", transcript: "world" });
  expect(updates).toHaveLength(4);
  expect(assistant.initialItems({ maxItems: 2, maxChars: 7 })).toEqual([{ role: "user", text: "lo" }, { role: "assistant", text: "world" }]);
  const copy = assistant.timeline(); copy[0].text = "changed";
  expect(assistant.timeline()[0].text).toBe("hello");
});

test("close aborts pending work and ignores late progress and results", async () => {
  const sent: Frame[] = [];
  let release!: () => void;
  const assistant = createRealtimeAssistant({ send: e => { sent.push(e); }, delegate_task: async (_args, ctx) => {
    await new Promise<void>(r => { release = r; });
    expect(ctx.signal.aborted).toBe(true);
    await ctx.progress("late"); return "late";
  } });
  const pending = assistant.handle(call("delegate_task", "a", '{}'));
  assistant.close(); release(); await pending;
  expect(sent).toEqual([]);
});

test("only dispatches registered Skydive tools and handles object arguments", async () => {
  const sent: Frame[] = [];
  const lookup = jest.fn(async ({ q }) => ({ result: q }));
  const assistant = createRealtimeAssistant({ tools: { lookup }, send: event => { sent.push(event); } });
  await assistant.handle({ type: "tool.call", call_id: "a", name: "lookup", arguments: { q: "ok" } });
  await assistant.handle({ type: "tool.call", call_id: "b", name: "constructor" });
  expect(lookup).toHaveBeenCalledTimes(1);
  expect(sent[0].item).toMatchObject({ call_id: "a", output: '{"result":"ok"}' });
  expect(sent[1].item).toMatchObject({ call_id: "b", output: expect.stringContaining("No callback") });
});
