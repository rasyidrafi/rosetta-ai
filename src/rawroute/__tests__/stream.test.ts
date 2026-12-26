import {
  convertStreamBody,
  createSseDecoder,
  drainSseFrames,
  filterUnrequestedChatUsage,
  isFailedStreamEvent,
  isTerminalStreamEvent,
  takeSseEvent,
} from "../stream";
import type { RosettaRoundTrip } from "../types";

const encoder = new TextEncoder();
function source(text: string) {
  return new ReadableStream<Uint8Array>({
    start(c) {
      for (const part of [text.slice(0, 11), text.slice(11)]) c.enqueue(encoder.encode(part));
      c.close();
    },
  });
}
const frame = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;
function converter() {
  const flush = jest.fn(() => [{ type: "response.completed" }]);
  const convert = jest.fn(() => []);
  return {
    instance: {
      convertRequest: v => v,
      convertResponse: v => v,
      convertStreamEvent: convert,
      flushTerminalEvents: flush,
    } as RosettaRoundTrip,
    flush,
    convert,
  };
}

test("stream observers decode split UTF-8 and flush the final unterminated event once", () => {
  const seen: string[] = [];
  const decoder = createSseDecoder(event => seen.push(event.data));
  const bytes = encoder.encode("data: é\r\n\r\ndata: end");
  decoder.write(bytes.slice(0, 7));
  decoder.write(bytes.slice(7));
  expect(seen).toEqual(["é"]);
  decoder.finish();
  decoder.finish();
  expect(seen).toEqual(["é", "end"]);
});

test("fragmented long events emit at the same byte as a full pending-buffer scan", () => {
  const payload = "event: update\r\n" + "data: é\r\n".repeat(40) + "data: end";
  const input = ["\n\n", "\r\n\r\n", "\r\r", "\n\r", "\r\n\n", "\r\r\n", "\n\r\n", ""]
    .map(separator => payload + separator)
    .join("");
  const expected: unknown[] = [];
  const actual: unknown[] = [];
  let offset = 0;
  let pending = "";
  const utf8 = new TextDecoder();
  const decoder = createSseDecoder(event => actual.push({ offset, event }));
  for (const byte of encoder.encode(input)) {
    const chunk = Uint8Array.of(byte);
    offset++;
    pending = drainSseFrames(pending + utf8.decode(chunk, { stream: true }), event =>
      expected.push({ offset, event })
    );
    decoder.write(chunk);
  }
  offset++;
  drainSseFrames(pending + utf8.decode() + "\n\n", event => expected.push({ offset, event }));
  decoder.finish();
  expect(actual).toEqual(expected);
});

test("pending limit drops incomplete fragments but not a completed oversized event", () => {
  const seen: string[] = [];
  const decoder = createSseDecoder(event => seen.push(event.data), 300);
  const prefix = "data: " + "x".repeat(294);
  decoder.write(encoder.encode(prefix));
  decoder.write(encoder.encode("y"));
  decoder.write(encoder.encode(prefix));
  decoder.write(encoder.encode("z\n\n"));
  decoder.finish();
  expect(seen).toEqual(["x".repeat(294) + "z"]);
});

test.each(["\n\n", "\r\n\r\n", "\r\r", "\n\r\n"])(
  "single-line data preserves empty values and strips at most one space with %j",
  separator => {
    for (const value of ["", " ", "  text ", "\ttext", "é\u2028text"]) {
      const frame = `data:${value}${separator}`;
      expect(takeSseEvent(frame + "tail")).toEqual({
        consumed: true,
        event: { event: "", data: value.replace(/^ /, "") },
        frame,
        rest: "tail",
      });
    }
  }
);

test("frames split across CRLF boundaries and preserve original frames", () => {
  expect(takeSseEvent("data: x\r\n\r").consumed).toBe(false);
  const seen: unknown[] = [];
  expect(drainSseFrames("event: x\r\ndata: one\r\ndata: two\r\n\r\ntail", e => seen.push(e))).toBe(
    "tail"
  );
  expect(seen).toEqual([{ event: "x", data: "one\ntwo" }]);
});

test("EOF finalizes only after all requested chat choices finish", async () => {
  const c = converter();
  const text =
    frame({ choices: [{ index: 0, finish_reason: "stop" }] }) +
    frame({ choices: [{ index: 1, finish_reason: "stop" }] });
  const result = await new Response(
    convertStreamBody(source(text), c.instance, "openai-responses", new AbortController(), false, 2)
  ).text();
  expect(result).toContain("response.completed");
  expect(c.flush).toHaveBeenCalledTimes(1);
  const incomplete = converter();
  await new Response(
    convertStreamBody(
      source(frame({ choices: [], usage: { total_tokens: 1 } })),
      incomplete.instance,
      "openai-responses",
      new AbortController(),
      false,
      1
    )
  ).text();
  expect(incomplete.flush).not.toHaveBeenCalled();
});

test("error terminates conversion without flush or chat DONE", async () => {
  const c = converter();
  const body =
    frame({ error: { message: "synthetic failure", code: "bad_value" } }) + "data: [DONE]\n\n";
  const result = await new Response(
    convertStreamBody(source(body), c.instance, "openai-chat", new AbortController(), false, 1)
  ).text();
  expect(result).toContain("synthetic failure");
  expect(result).not.toContain("[DONE]");
  expect(c.flush).not.toHaveBeenCalled();
  expect(c.convert).not.toHaveBeenCalled();
  expect(isFailedStreamEvent("response.failed", {})).toBe(true);
  expect(isTerminalStreamEvent("", { error: { message: "bad" } })).toBe(true);
});

test("filters usage-only chat frames", async () => {
  const input =
    frame({ choices: [], usage: { total_tokens: 2 } }) +
    frame({ choices: [{ index: 0 }] }) +
    "data: [DONE]\n\n";
  const output = await new Response(
    filterUnrequestedChatUsage(source(input), new AbortController())
  ).text();
  expect(output).not.toContain("total_tokens");
  expect(output).toContain("[DONE]");
});

test("usage filter preserves fragmented comments, mixed endings and unterminated EOF", async () => {
  const comment = ": " + "é".repeat(300) + "\r\n\r";
  const usage = frame({ choices: [], usage: { detail: "x".repeat(300) } });
  const end = "data: [DONE]";
  const input = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const byte of encoder.encode(comment + usage + end))
        controller.enqueue(Uint8Array.of(byte));
      controller.close();
    },
  });
  const output = filterUnrequestedChatUsage(input, new AbortController());
  expect(await new Response(output).text()).toBe(comment + end);
});

test("Responses stream errors have the SDK shape and the next sequence number", async () => {
  const c = converter();
  c.instance.convertStreamEvent = () => [
    { type: "response.created", sequence_number: 0 },
    { type: "response.in_progress", sequence_number: 1 },
  ];
  const body =
    frame({ type: "message_start" }) +
    frame({ type: "error", error: { message: "failed", code: "bad_request" } });
  const result = await new Response(
    convertStreamBody(source(body), c.instance, "openai-responses", new AbortController(), false)
  ).text();
  const events: unknown[] = [];
  drainSseFrames(result, e => events.push(JSON.parse(e.data)));
  expect(events.at(-1)).toEqual({
    type: "error",
    message: "failed",
    code: "bad_request",
    param: null,
    sequence_number: 2,
  });
  expect(c.flush).not.toHaveBeenCalled();
});

test.each([
  frame({ choices: [{ index: 0, finish_reason: false }] }),
  frame({ error: "upstream failed" }) + "data: [DONE]\n\n",
])("invalid finish or string error must not trigger a terminal success", async input => {
  const c = converter();
  const result = await new Response(
    convertStreamBody(
      source(input),
      c.instance,
      "openai-responses",
      new AbortController(),
      false,
      1
    )
  ).text();
  expect(c.flush).not.toHaveBeenCalled();
  expect(result).not.toContain("response.completed");
  if (input.includes("upstream failed")) expect(result).toContain('"message":"upstream failed"');
});
