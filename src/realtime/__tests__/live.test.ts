import { createLiveTranslator, decodeLiveEvent } from "../live";

const make = () =>
  createLiveTranslator({ model: "gpt-live-1.1-codex", sessionId: "s", instructions: "help" });

test("starts once and decodes Codex V3 transcript lifecycle with correlated GA ids", () => {
  const t = make();
  expect(t.start()).toEqual([
    { type: "session.update", session: { instructions: "help", delegation: { type: "client" } } },
  ]);
  expect(t.start()).toEqual([]);
  expect(t.fromProvider({ type: "session.started", session: { id: "native" } })[0].type).toBe(
    "session.created"
  );
  const input = t.fromProvider({ type: "input_transcript.added", item: { id: "i", text: "hi" } });
  const done = t.fromProvider({ type: "turn.done", turn: { role: "user", transcript: "hi" } });
  expect(
    input.find(e => e.type === "conversation.item.input_audio_transcription.delta")?.item_id
  ).toBe("i");
  expect(done[0]).toMatchObject({
    type: "conversation.item.input_audio_transcription.completed",
    item_id: "i",
    transcript: "hi",
  });
  const output = t.fromProvider({ type: "output_transcript.added", item: { text: "hello" } });
  const delta = output.find(e => e.type === "response.output_audio_transcript.delta");
  const audio = t.fromProvider({ type: "output_audio.delta", audio: "AAE=" });
  const end = t.fromProvider({
    type: "turn.done",
    turn: { role: "assistant", transcript: "hello" },
  });
  expect(audio[0]).toMatchObject({
    type: "response.output_audio.delta",
    item_id: delta?.item_id,
    response_id: delta?.response_id,
  });
  expect(end.find(e => e.type === "response.done")).toMatchObject({
    response: { id: delta?.response_id, status: "completed" },
  });
});

test("delegations are correlated, deduplicated and output split at UTF-8 boundaries", () => {
  const t = make();
  const f = {
    type: "delegation.created",
    item: {
      type: "delegation",
      target: "client",
      id: "d",
      content: [{ type: "input_text", text: "do it" }],
    },
  };
  const result = t.fromProvider(f);
  expect(result.find(e => e.type === "response.function_call_arguments.done")).toMatchObject({
    call_id: "d",
    name: "delegate_task",
    arguments: '{"task":"do it"}',
  });
  expect(t.fromProvider(f)).toEqual([]);
  const text = "a".repeat(499) + "😀".repeat(150);
  const translated = t.fromClient({
    type: "conversation.item.create",
    item: { type: "function_call_output", call_id: "d", output: text },
  });
  expect(translated.upstream.every(frame => frame.channel === "speakable")).toBe(true);
  const pieces = translated.upstream.map(e => (e.content as { text: string }[])[0].text);
  expect(pieces.join("")).toBe(text);
  expect(pieces.every(p => new TextEncoder().encode(p).length <= 500)).toBe(true);
  expect(
    t.fromClient({
      type: "conversation.item.create",
      item: { type: "function_call_output", call_id: "d", output: "duplicate" },
    }).downstream[0].type
  ).toBe("error");
});

test("text and PCM are mapped and unsupported controls fail explicitly", () => {
  const t = make();
  expect(
    t.fromClient({
      type: "conversation.item.create",
      item: { type: "message", role: "user", content: [{ type: "input_text", text: "hey" }] },
    }).upstream
  ).toEqual([{ type: "session.context.append", content: [{ type: "input_text", text: "hey" }] }]);
  expect(t.fromClient({ type: "input_audio_buffer.append", audio: "AAE=" }).upstream).toEqual([
    { type: "input_audio.append", audio: "AAE=" },
  ]);
  for (const frame of [
    { type: "response.cancel" },
    { type: "response.create" },
    { type: "input_audio_buffer.append", audio: "bad!" },
  ])
    expect(t.fromClient(frame).downstream[0].type).toBe("error");
});

test("malformed and unknown provider events remain distinguishable", () => {
  expect(decodeLiveEvent({ type: "turn.done", turn: { role: "system" } }).kind).toBe("invalid");
  expect(decodeLiveEvent({ type: "new.native.event", value: 42 })).toEqual({
    kind: "unknown",
    frame: { type: "new.native.event", value: 42 },
  });
  expect(
    make().fromProvider({ type: "delegation.created", item: { target: "server" } })[0].type
  ).toBe("error");
});
test("preserves V3 errors and adds items for transcript-only turns", () => {
  const t = make();
  for (const frame of [{ message: "first" }, { error: "first" }])
    expect(t.fromProvider({ type: "error", ...frame })[0]).toMatchObject({
      type: "error",
      error: { message: "first" },
    });
  const events = t.fromProvider({ type: "turn.done", turn: { role: "user", transcript: "hello" } });
  expect(events[0]).toMatchObject({
    type: "conversation.item.added",
    item: { id: events[1].item_id },
  });
});
test("WebRTC reflections never synthesize a turn, replay audio or raise errors", () => {
  const t = make();
  for (const type of [
    "turn.created",
    "turn.delta",
    "session.usage.updated",
    "session.output_audio.delta",
    "session.input_audio.append",
  ]) {
    expect(t.fromProvider({ type, delta: "AAE=" })).toEqual([]);
  }
  expect(
    t.fromClient({ type: "session.update", session: { type: "realtime", instructions: "updated" } })
      .downstream[0].type
  ).toBe("error");
  expect(
    t.fromClient({ type: "session.update", session: { audio: { output: { voice: "other" } } } })
      .downstream[0].type
  ).toBe("error");
});
test("assistant and function conversation items correlate, terminal events are visible", () => {
  const t = make();
  const assistant = t.fromProvider({
    type: "turn.done",
    turn: { role: "assistant", transcript: "ok" },
  });
  const tool = t.fromProvider({
    type: "delegation.created",
    item: {
      id: "task",
      type: "delegation",
      target: "client",
      content: [{ type: "input_text", text: "test" }],
    },
  });
  for (const events of [assistant, tool]) {
    const item = events.find(e => e.type === "conversation.item.added")?.item as { id: string };
    expect(item.id).toBeTruthy();
    expect(events.find(e => e.type === "conversation.item.done")?.item).toMatchObject({
      id: item.id,
      status: "completed",
    });
  }
  expect(t.fromProvider({ type: "session.closed" })[0].type).toBe("session.closed");
});
test("closure is terminal in both directions", () => {
  const t = make();
  expect(t.fromProvider({ type: "session.closed" })).toHaveLength(1);
  expect(t.fromProvider({ type: "session.closed" })).toEqual([]);
  expect(t.fromProvider({ type: "output_audio.delta", audio: "AAE=" })).toEqual([]);
  expect(t.start()).toEqual([]);
  expect(t.fromClient({ type: "input_audio_buffer.append", audio: "AAE=" }).upstream).toEqual([]);
});
