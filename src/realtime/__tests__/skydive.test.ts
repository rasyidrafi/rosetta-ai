import { createSkydiveRealtimeTranslator } from "../skydive";
import { createSkydiveTranslator } from "../skydive";

describe("Skydive data channel translation", () => {
  test("uses exercised text wire and correlates acknowledgement", () => {
    const t = createSkydiveTranslator();
    expect(t.fromClient({ type: "input.text", text: "hi" }).downstream).toHaveLength(1);
    t.fromProvider({ type: "session.created", session: { id: "s" } });
    const wire = t.fromClient({
      type: "input.text",
      text: "hi",
      event_id: "evt_1",
      submission_id: "s1",
    }).upstream;
    expect(wire).toEqual([
      {
        type: "input.text.append",
        text: "hi",
        event_id: "evt_1",
        submission_id: "s1",
        source: "typed",
      },
    ]);
    expect(t.fromProvider({ type: "input.accepted", client_event_id: "evt_1" })[0]).toMatchObject({
      type: "input.accepted",
      client_event_id: "evt_1",
    });
  });
  test("ready only, deduplication, drawing and ordered results", () => {
    const t = createSkydiveTranslator();
    t.fromProvider({ type: "session.created" });
    const events = t.fromProvider({
      type: "computer.commands",
      batch_seq: 2,
      updates: [
        { op: "begin", command_id: "a" },
        { op: "ready", command_id: "a", command: { type: "computer.text", text: "write" } },
        {
          op: "ready",
          id: "b",
          command: { type: "computer.ink", tool: "text1", points: ["1,2"], text: "label" },
        },
        { op: "ready", command_id: "a", command: { type: "computer.text" } },
      ],
    });
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({
      type: "computer.call",
      call_id: "a",
      action: { type: "text", text: "write" },
    });
    expect(events[1]).toMatchObject({ call_id: "b", action: { type: "drawing", tool: "text1" } });
    expect(
      t.fromClient({ type: "computer.result", command_id: "b", status: "failed", timestamp: 2 })
        .upstream
    ).toEqual([]);
    expect(
      t.fromClient({ type: "computer.result", command_id: "a", status: "succeeded", timestamp: 1 })
        .upstream
    ).toEqual([
      expect.objectContaining({
        type: "computer.command.results",
        held_modifiers: [],
        results: [
          { command_id: "a", status: "succeeded", timestamp: 1 },
          { command_id: "b", status: "failed", timestamp: 2, code: "execution_failed" },
        ],
      }),
    ]);
    expect(
      t.fromClient({ type: "computer.result", command_id: "a", status: "succeeded", timestamp: 3 })
        .downstream
    ).toHaveLength(1);
  });
  test("cancellation unblocks buffered results and unknown events remain available", () => {
    const t = createSkydiveTranslator();
    t.fromProvider({ type: "session.created" });
    t.fromProvider({
      type: "computer.commands",
      updates: [
        { op: "ready", command_id: "a", command: { type: "computer.move", x: 1, y: 2 } },
        { op: "ready", command_id: "b", command: { type: "future" } },
      ],
    });
    t.fromClient({ type: "computer.result", command_id: "b", status: "succeeded", timestamp: 4 });
    expect(
      t.fromProvider({
        type: "computer.commands",
        updates: [{ op: "cancelled", command_id: "a" }],
      })[0]
    ).toMatchObject({ type: "computer.cancelled", call_id: "a" });
    expect(t.fromClient({ type: "computer.flush" }).upstream[0]).toMatchObject({
      results: [{ command_id: "b" }],
    });
    expect(t.fromProvider({ type: "new.event", value: 1 })).toEqual([
      { type: "native.event", native: { type: "new.event", value: 1 } },
    ]);
    t.fromProvider({ type: "session.closed" });
    expect(t.fromClient({ type: "input.text", text: "late" }).downstream).toHaveLength(1);
  });
});
test("cancelling an out-of-order result discards it", () => {
  const t = createSkydiveTranslator();
  t.fromProvider({ type: "session.created" });
  t.fromProvider({
    type: "computer.commands",
    updates: ["a", "b"].map(id => ({ op: "ready", id, command: { type: "click" } })),
  });
  const result = (command_id: string) =>
    t.fromClient({ type: "computer.result", command_id, status: "succeeded", timestamp: 1 });
  expect(result("b").upstream).toEqual([]);
  t.fromProvider({ type: "computer.commands", updates: [{ op: "cancelled", id: "b" }] });
  expect(result("a").upstream[0].results).toHaveLength(1);
});
test("GA computer_action calls map to ordered Skydive results and text input", () => {
  const t = createSkydiveRealtimeTranslator();
  expect(t.fromProvider({ type: "session.created" })[0]).toMatchObject({
    type: "session.created",
    session: { model: "codex/skydive" },
  });
  const result = t.fromProvider({
    type: "computer.commands",
    updates: [{ op: "ready", id: "cmd", command: { type: "computer.ink", text: "OK" } }],
  });
  const args = result.find(e => e.type === "response.function_call_arguments.done")!;
  expect(args).toMatchObject({ name: "computer_action", call_id: "cmd" });
  expect(JSON.parse(String(args.arguments))).toMatchObject({
    action: { type: "drawing", text: "OK" },
  });
  const reply = {
    type: "conversation.item.create",
    item: {
      type: "function_call_output",
      call_id: "cmd",
      output: JSON.stringify({ status: "failed", code: "execution_failed" }),
    },
  };
  expect(t.fromClient(reply).upstream[0]).toMatchObject({
    type: "computer.command.results",
    results: [{ command_id: "cmd", status: "failed" }],
  });
  expect(t.fromClient(reply).downstream[0].type).toBe("error");
  expect(
    t.fromClient({
      type: "conversation.item.create",
      item: { type: "message", role: "user", content: [{ type: "input_text", text: "hello" }] },
    }).upstream[0]
  ).toMatchObject({ type: "input.text.append", text: "hello" });
});
test("GA errors preserve the native reason", () => {
  const frame = { type: "error", error: { message: "declined" } };
  expect(createSkydiveRealtimeTranslator().fromProvider(frame)[0]).toMatchObject({
    type: "error",
    error: { message: "declined" },
    native: frame,
  });
});
