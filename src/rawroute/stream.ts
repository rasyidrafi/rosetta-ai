import { objectValue, type Payload, type Protocol, type RosettaRoundTrip } from "./types";
import { makeClientError, upstreamErrorDetails } from "./errors";

function eventObjects(value: unknown) {
  if (Array.isArray(value))
    return value.flatMap(entry => (objectValue(entry) ? [entry as Record<string, unknown>] : []));
  return objectValue(value) ? [value as Record<string, unknown>] : [];
}

function encodeSse(value: Record<string, unknown>, client: Protocol) {
  const data = JSON.stringify(value);
  const eventType = typeof value.type === "string" ? value.type : undefined;
  if (client === "openai-chat") return `data: ${data}\n\n`;
  return `${eventType ? `event: ${eventType}\n` : ""}data: ${data}\n\n`;
}

export type ParsedSseEvent = { event: string; data: string };

function findSseSeparator(buffer: string, firstBreak: number, final = false) {
  let previousStart = -1;
  let previousEnd = -1;
  for (let index = firstBreak; index < buffer.length; ) {
    const character = buffer[index];
    let end: number;
    if (character === "\r") {
      // Hold a trailing CR until the next chunk establishes CR vs CRLF.
      if (index + 1 === buffer.length && !final) return undefined;
      end = buffer[index + 1] === "\n" ? index + 2 : index + 1;
    } else if (character === "\n") end = index + 1;
    else {
      previousStart = -1;
      previousEnd = -1;
      index += 1;
      continue;
    }
    if (previousEnd === index) return { start: previousStart, end };
    previousStart = index;
    previousEnd = end;
    index = end;
  }
  return undefined;
}

export function takeSseEvent(buffer: string, final = false): {
  consumed: boolean;
  event?: ParsedSseEvent;
  frame?: string;
  rest: string;
} {
  const firstBreak = buffer.search(/[\r\n]/);
  if (firstBreak < 0) return { consumed: false, rest: buffer };
  const separator = findSseSeparator(buffer, firstBreak, final);
  if (!separator) return { consumed: false, rest: buffer };
  const raw = buffer.slice(0, separator.start);
  const rest = buffer.slice(separator.end);
  const frame = buffer.slice(0, separator.end);
  // Most Chat frames are one data line. Avoid splitting and rejoining the payload.
  if (firstBreak === separator.start && raw.startsWith("data:")) {
    const data = raw.slice(raw[5] === " " ? 6 : 5);
    return { consumed: true, event: { event: "", data }, frame, rest };
  }
  let event = "";
  const data: string[] = [];
  for (const line of raw.split(/\r\n|\r|\n/)) {
    if (!line || line.startsWith(":")) continue;
    if (line.startsWith("event:")) event = line.slice(6).trim();
    else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
  }
  return {
    consumed: true,
    event: data.length ? { event, data: data.join("\n") } : undefined,
    frame,
    rest,
  };
}

export function drainSseFrames(buffer: string, consume: (event: ParsedSseEvent) => void) {
  let rest = buffer;
  while (true) {
    const next = takeSseEvent(rest);
    if (!next.consumed) return next.rest;
    rest = next.rest;
    if (next.event) consume(next.event);
  }
}

/** Stateful UTF-8 framing shared by usage accounting and response affinity. */
export function createSseDecoder(
  consume: (event: ParsedSseEvent) => void,
  pendingLimit = Infinity
) {
  return createFrameDecoder(
    (buffer, final) => drainSseFrames(final ? buffer + "\n\n" : buffer, consume),
    pendingLimit
  );
}

function createFrameDecoder(
  drain: (buffer: string, final: boolean) => string,
  pendingLimit = Infinity
) {
  const decoder = new TextDecoder();
  let buffer = "";
  let tail = "";
  return {
    write(chunk: Uint8Array) {
      const text = decoder.decode(chunk, { stream: true });
      if (!text) return;
      // Every pair of line endings contains LF-LF, LF-CR or CR-CR. Keep two
      // characters for a pending second CR that needs lookahead. Only inspect
      // the new fragment so we don't flatten and rescan a growing string.
      const probe = tail && tail + text;
      if (probe && !/\n[\r\n]|\r\r/.test(probe)) {
        buffer += text;
        tail = probe.slice(-2);
      } else {
        buffer = drain(buffer + text, false);
        // For short frames a direct parse is cheaper than a second regex.
        tail = buffer.length >= 256 ? buffer.slice(-2) : "";
      }
      if (buffer.length > pendingLimit) buffer = tail = "";
    },
    finish() {
      buffer += decoder.decode();
      if (buffer && buffer.length <= pendingLimit) drain(buffer, true);
      buffer = tail = "";
    },
  };
}

const terminalTypes = [
  "message_stop",
  "response.completed",
  "response.incomplete",
  "response.failed",
  "response.cancelled",
  "response.canceled",
  "response.done",
  "message.completed",
  "message.done",
  "done",
  "error",
];
const failedTypes = ["error", "response.failed", "response.cancelled", "response.canceled"];
const normalized = (value: unknown) =>
  typeof value === "string" ? value.trim().toLowerCase() : "";

export function isFailedStreamEvent(eventName: string, parsed: Payload | undefined): boolean {
  const response = objectValue(parsed?.response);
  return (
    failedTypes.includes(normalized(eventName)) ||
    failedTypes.includes(normalized(parsed?.type)) ||
    ["failed", "cancelled", "canceled"].includes(normalized(response?.status)) ||
    Boolean(parsed?.error) ||
    Boolean(response?.error)
  );
}

export function isTerminalStreamEvent(eventName: string, parsed: Payload | undefined): boolean {
  const status = normalized(objectValue(parsed?.response)?.status);
  return (
    isFailedStreamEvent(eventName, parsed) ||
    terminalTypes.includes(normalized(eventName)) ||
    terminalTypes.includes(normalized(parsed?.type)) ||
    ["completed", "complete", "incomplete", "failed", "cancelled", "canceled"].includes(status)
  );
}

/** The accounting and output branches must agree on which Chat EOFs are complete. */
export class StreamCompletion {
  terminalEventSeen = false;
  failed = false;
  private readonly finishedChoices = new Set<number>();

  constructor(private readonly chatChoiceCount?: number) {}

  observe(event: ParsedSseEvent): Payload | undefined {
    if (event.data.trim() === "[DONE]") {
      this.terminalEventSeen = true;
      return;
    }
    const parsed = objectValue(JSON.parse(event.data));
    if (!parsed) throw new Error("Invalid provider event");
    this.failed ||= isFailedStreamEvent(event.event, parsed);
    this.terminalEventSeen ||= isTerminalStreamEvent(event.event, parsed);
    const count = this.chatChoiceCount;
    if (count !== undefined && Array.isArray(parsed.choices)) {
      parsed.choices.forEach((choice, position) => {
        const value = objectValue(choice);
        const index = value?.index === undefined ? position : value.index;
        if (
          normalized(value?.finish_reason) !== "" &&
          typeof index === "number" &&
          Number.isInteger(index) &&
          index >= 0 &&
          index < count
        )
          this.finishedChoices.add(index);
      });
    }
    return parsed;
  }

  completedNormally(cleanEof: boolean) {
    const allFinished =
      this.chatChoiceCount !== undefined &&
      this.chatChoiceCount > 0 &&
      this.finishedChoices.size === this.chatChoiceCount;
    return !this.failed && (this.terminalEventSeen || (cleanEof && allFinished));
  }
}

export function convertStreamBody(
  source: ReadableStream<Uint8Array>,
  converter: RosettaRoundTrip,
  client: Protocol,
  abort: AbortController,
  includeChatStreamUsage: boolean,
  chatChoiceCount?: number
) {
  const reader = source.getReader();
  const encoder = new TextEncoder();
  const queue: Uint8Array[] = [];
  const completion = new StreamCompletion(chatChoiceCount);
  let ended = false;
  let sequence = 0;
  const enqueue = (value: Payload) => {
    if (
      client === "openai-chat" &&
      !includeChatStreamUsage &&
      Array.isArray(value.choices) &&
      value.choices.length === 0 &&
      Object.hasOwn(value, "usage")
    )
      return;
    if (typeof value.sequence_number === "number") sequence = value.sequence_number + 1;
    queue.push(encoder.encode(encodeSse(value, client)));
  };
  const finalize = () => {
    if (abort.signal.aborted || !completion.completedNormally(true)) return;
    const final = converter.flushTerminalEvents?.() ?? converter.finalizeStream?.();
    eventObjects(final).forEach(enqueue);
    if (client === "openai-chat") queue.push(encoder.encode("data: [DONE]\n\n"));
  };
  const readEvents = async () => {
    while (!queue.length && !ended) {
      const next = await reader.read();
      if (next.done) {
        ended = true;
        decoder.finish();
        finalize();
        break;
      }
      decoder.write(next.value);
    }
  };
  const consumeEvent = (event: ParsedSseEvent) => {
    if (completion.failed || abort.signal.aborted) return;
    let parsed: Payload | undefined;
    try {
      parsed = completion.observe(event);
    } catch {
      throw new Error("The provider returned an invalid event during protocol conversion.");
    }
    if (!parsed) return;
    if (completion.failed) {
      const details = upstreamErrorDetails(parsed);
      if (client === "openai-responses") {
        enqueue({
          type: "error",
          message: details.message,
          code: details.code ?? null,
          param: null,
          sequence_number: sequence,
        });
      } else {
        enqueue(makeClientError(client, details));
      }
      return;
    }
    const convert = converter.convertStreamEvent || converter.convertStreamChunk;
    if (!convert) throw new Error("The converter does not support streaming responses.");
    eventObjects(convert.call(converter, parsed)).forEach(enqueue);
  };
  const decoder = createSseDecoder(consumeEvent);
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        await readEvents();
        const value = queue.shift();
        if (value) controller.enqueue(value);
        else if (ended) controller.close();
      } catch (error) {
        abort.abort(error);
        await reader.cancel(error).catch(() => undefined);
        controller.error(error);
      }
    },
    async cancel(reason) {
      abort.abort(reason);
      await reader.cancel(reason).catch(() => undefined);
    },
  });
}

function chatUsageOnly(event: ParsedSseEvent | undefined) {
  if (!event || event.data.trim() === "[DONE]") return false;
  try {
    const value = objectValue(JSON.parse(event.data));
    return Boolean(
      value &&
      Array.isArray(value.choices) &&
      value.choices.length === 0 &&
      Object.hasOwn(value, "usage")
    );
  } catch {
    return false;
  }
}

export function filterUnrequestedChatUsage(
  source: ReadableStream<Uint8Array>,
  abort: AbortController
) {
  const reader = source.getReader();
  const encoder = new TextEncoder();
  const queue: Uint8Array[] = [];
  let ended = false;
  const decoder = createFrameDecoder((buffer, final) => {
    if (final) {
      if (!chatUsageOnly(takeSseEvent(buffer + "\n\n").event)) queue.push(encoder.encode(buffer));
      return "";
    }
    while (buffer) {
      const next = takeSseEvent(buffer);
      if (!next.consumed) break;
      buffer = next.rest;
      if (next.frame && !chatUsageOnly(next.event)) queue.push(encoder.encode(next.frame));
    }
    return buffer;
  });
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        while (!queue.length && !ended) {
          const next = await reader.read();
          if (next.done) {
            ended = true;
            decoder.finish();
            break;
          }
          decoder.write(next.value);
        }
        const value = queue.shift();
        if (value) controller.enqueue(value);
        else if (ended) controller.close();
      } catch (error) {
        abort.abort(error);
        await reader.cancel(error).catch(() => undefined);
        controller.error(error);
      }
    },
    async cancel(reason) {
      abort.abort(reason);
      await reader.cancel(reason).catch(() => undefined);
    },
  });
}
