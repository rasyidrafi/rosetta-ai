import { functionCallEvents } from "./function-call";
/** A transport-free translator for the undocumented Skydive data channel.
 *
 * const t = createSkydiveTranslator();
 * t.fromProvider({type: 'session.created', session: {id: 's'}});
 * const {upstream} = t.fromClient({type: 'input.text', text: 'Hello'});
 * // Send JSON.stringify(upstream[0]) on the ordered negotiated channel 0.
 * // For each computer.call, display or handle its action and report the result:
 * t.fromClient({type:'computer.result', command_id:'c', status:'succeeded', timestamp:123});
 *
 * Timestamps are integer microseconds on the caller's monotonic session clock.
 * The caller owns transport, rendering, consent, action handling, and timestamps.
 * `computer.call` resembles a Responses computer_call but is not a Responses item:
 * Skydive has no verified response ID, screenshot result, or completion semantics.
 */
export type SkydiveFrame = Record<string, unknown>;
export type SkydiveClientResult = { upstream: SkydiveFrame[]; downstream: SkydiveFrame[] };

type Pending = { id: string; result?: SkydiveFrame; modifiers?: string[]; cancelled?: boolean };
const obj = (value: unknown): value is SkydiveFrame =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const string = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const drawings = new Set([
  "ink",
  "annotations.clear",
  "box",
  "fill",
  "rect",
  "line",
  "platter",
  "circle",
  "arc",
  "polyline",
  "label",
  "canvas",
  "canvas.list",
  "angle",
]);
const actions = new Set([
  "move",
  "click",
  "double_click",
  "drag",
  "scroll",
  "press",
  "hold",
  "hotkey",
  "text",
  "release",
  "sleep",
  "wait",
  "stop",
  "hangup",
  "inspect",
  "confirm",
  "confirm.cancel",
  "task.activate",
  "task.dismiss",
  "task.finish",
]);

export function createSkydiveTranslator() {
  let state: "connecting" | "ready" | "closed" = "connecting";
  let sequence = 0;
  const prefix =
    globalThis.crypto?.randomUUID?.() ?? `${Date.now()}_${Math.random().toString(36).slice(2)}`;
  const id = () => `evt_${prefix}_${++sequence}`;
  const seen = new Set<string>();
  const pending: Pending[] = [];
  const byId = new Map<string, Pending>();
  const tools: { id: string; output?: unknown; done: boolean }[] = [];
  const toolIds = new Set<string>();
  const error = (message: string): SkydiveFrame => ({ type: "translator.error", message });

  function flush(): SkydiveFrame[] {
    const results: SkydiveFrame[] = [];
    let modifiers: string[] = [];
    while (pending.length && (pending[0].result || pending[0].cancelled)) {
      const item = pending.shift()!;
      byId.delete(item.id);
      if (item.result) {
        results.push(item.result);
        modifiers = item.modifiers ?? [];
      }
    }
    return results.length
      ? [{ type: "computer.command.results", event_id: id(), results, held_modifiers: modifiers }]
      : [];
  }

  function fromProvider(frame: SkydiveFrame): SkydiveFrame[] {
    if (!obj(frame) || !string(frame.type)) return [error("Invalid provider event")];
    const native = frame;
    if (frame.type === "session.created") {
      if (state !== "connecting") return [error("Unexpected session.created")];
      state = "ready";
      return [{ type: "session.created", session: frame.session, native }];
    }
    if (frame.type === "session.closed") {
      state = "closed";
      pending.length = 0;
      byId.clear();
      tools.length = 0;
      return [{ type: "session.closed", reason: frame.reason, message: frame.message, native }];
    }
    if (frame.type === "computer.commands") {
      if (state !== "ready") return [error("Commands received outside an active session")];
      if (!Array.isArray(frame.updates)) return [error("Invalid computer.commands updates")];
      const out: SkydiveFrame[] = [];
      for (const update of frame.updates) {
        if (!obj(update)) {
          out.push(error("Invalid command update"));
          continue;
        }
        const commandId = string(update.command_id) ? update.command_id : update.id;
        if (!string(commandId)) {
          out.push(error("Command update missing ID"));
          continue;
        }
        if (update.op === "cancelled") {
          const item = byId.get(commandId);
          if (item) {
            item.result = undefined;
            item.cancelled = true;
          }
          if (!item) seen.add(commandId);
          out.push({
            type: "computer.cancelled",
            call_id: commandId,
            batch_seq: frame.batch_seq,
            native: update,
          });
          continue;
        }
        if (update.op !== "ready") {
          if (update.op !== "begin" && update.op !== "delta")
            out.push({ type: "native.event", native: update });
          continue;
        }
        if (seen.has(commandId)) continue;
        if (!obj(update.command) || !string(update.command.type)) {
          out.push(error(`Invalid ready command ${commandId}`));
          continue;
        }
        seen.add(commandId);
        const item: Pending = { id: commandId };
        pending.push(item);
        byId.set(commandId, item);
        const command = update.command;
        const kind = (command.type as string).replace(/^computer\./, "");
        const action = {
          ...command,
          type: drawings.has(kind) ? "drawing" : actions.has(kind) ? kind : "unknown",
          native_type: command.type,
        };
        out.push({
          type: "computer.call",
          call_id: commandId,
          batch_seq: frame.batch_seq,
          action,
          native: command,
        });
      }
      return out;
    }
    if (frame.type === "tool.call") {
      if (state !== "ready" || !string(frame.call_id)) return [error("Invalid tool call")];
      if (toolIds.has(frame.call_id)) return [];
      toolIds.add(frame.call_id);
      tools.push({ id: frame.call_id, done: false });
      return [{ ...frame, native: frame }];
    }
    if (frame.type === "input.accepted")
      return [
        {
          type: "input.accepted",
          client_event_id: frame.client_event_id,
          submission_id: frame.submission_id,
          native,
        },
      ];
    if (frame.type === "annotations.clear") return [{ type: "drawing.clear", native }];
    if (frame.type === "error") return [{ type: "error", native }];
    if (
      [
        "computer.label.updated",
        "computer.safety.started",
        "computer.safety.finished",
        "computer.inspect.started",
      ].includes(frame.type)
    )
      return [{ ...frame, native }];
    return [{ type: "native.event", native }];
  }

  function fromClient(event: SkydiveFrame): SkydiveClientResult {
    const upstream: SkydiveFrame[] = [];
    const downstream: SkydiveFrame[] = [];
    if (!obj(event) || !string(event.type))
      return { upstream, downstream: [error("Invalid client event")] };
    if (state !== "ready") return { upstream, downstream: [error("Session is not ready")] };
    if (event.type === "input.text") {
      if (
        typeof event.text !== "string" ||
        !event.text.length ||
        (event.event_id !== undefined && !string(event.event_id)) ||
        (event.submission_id !== undefined && !string(event.submission_id))
      )
        downstream.push(error("Invalid text input"));
      else
        upstream.push({
          type: "input.text.append",
          event_id: event.event_id ?? id(),
          submission_id: event.submission_id ?? id(),
          source: "typed",
          text: event.text,
        });
    } else if (event.type === "computer.result") {
      const item = string(event.command_id) ? byId.get(event.command_id) : undefined;
      if (
        !item ||
        item.result ||
        item.cancelled ||
        (event.status !== "succeeded" && event.status !== "failed") ||
        !Number.isSafeInteger(event.timestamp) ||
        (event.timestamp as number) < 0 ||
        (event.code !== undefined && !string(event.code)) ||
        (event.held_modifiers !== undefined &&
          (!Array.isArray(event.held_modifiers) || !event.held_modifiers.every(string)))
      )
        downstream.push(error("Invalid or duplicate command result"));
      else {
        item.modifiers = event.held_modifiers as string[] | undefined;
        item.result = {
          command_id: item.id,
          status: event.status,
          timestamp: event.timestamp,
          ...(event.status === "failed" ? { code: event.code ?? "execution_failed" } : {}),
        };
        upstream.push(...flush());
      }
    } else if (event.type === "tool.result") {
      const item = tools.find(t => t.id === event.call_id);
      if (!item || item.done || !("output" in event) || event.output === undefined)
        downstream.push(error("Invalid or duplicate tool result"));
      else {
        item.output = event.output;
        item.done = true;
        while (tools.length && tools[0].done) {
          const completed = tools.shift()!;
          upstream.push({
            type: "tool.result.submit",
            call_id: completed.id,
            output: completed.output,
          });
        }
      }
    } else if (event.type === "computer.flush") upstream.push(...flush());
    else if (event.type === "audio.clear") upstream.push({ type: "audio_clear" });
    else if (event.type === "computer.input.nack") {
      if (!string(event.reason)) downstream.push(error("Invalid input rejection"));
      else
        upstream.push({
          type: "computer.input.nack",
          reason: event.reason,
          ...(event.batch_seq === undefined ? {} : { batch_seq: event.batch_seq }),
        });
    } else if (event.type === "annotations.clear")
      upstream.push({ type: "annotations.clear", event_id: id() });
    else if (event.type === "native.send" && obj(event.frame) && string(event.frame.type))
      upstream.push(event.frame);
    else downstream.push(error("Unsupported client event"));
    return { upstream, downstream };
  }
  return { fromProvider, fromClient };
}

/**
 * OpenAI Realtime function-call facade for applications already handling GA tools.
 * Skydive-only cancellation, safety, acknowledgements and drawing signals remain
 * explicit extension events. Calling the application is never automatic.
 */
export function createSkydiveRealtimeTranslator() {
  const codec = createSkydiveTranslator();
  const externalCalls = new Set<string>();
  const start = performance.now();
  let sequence = 0;
  const id = (prefix: string) => prefix + "_" + ++sequence;
  const event = (type: string, fields: SkydiveFrame) => ({ type, event_id: id("evt"), ...fields });
  const error = (message: string) =>
    event("error", { error: { type: "invalid_request_error", message } });
  const fail = (message: string) => ({ upstream: [], downstream: [error(message)] });
  function fromProvider(frame: SkydiveFrame): SkydiveFrame[] {
    return codec.fromProvider(frame).flatMap((item): SkydiveFrame[] => {
      if (item.type === "computer.call")
        return functionCallEvents(
          "computer_action",
          item.call_id as string,
          { action: item.action },
          id,
          event
        );
      if (item.type === "tool.call") {
        externalCalls.add(item.call_id as string);
        return [item];
      }
      if (item.type === "translator.error") return [error(String(item.message))];
      if (item.type === "session.created")
        return [
          event("session.created", {
            session: {
              id: id("sess"),
              type: "realtime",
              object: "realtime.session",
              model: "codex/skydive",
              tools: [
                {
                  type: "function",
                  name: "computer_action",
                  parameters: {
                    type: "object",
                    properties: { action: { type: "object" } },
                    required: ["action"],
                  },
                },
              ],
            },
          }),
        ];
      if (item.type === "error") {
        const detail = obj(frame.error) ? frame.error : {};
        const message =
          [detail.message, frame.message, frame.error].find(string) ?? "Skydive request failed";
        return [
          event("error", { error: { type: "server_error", ...detail, message }, native: frame }),
        ];
      }
      return [item];
    });
  }
  function fromClient(frame: SkydiveFrame): SkydiveClientResult {
    if (!obj(frame) || !string(frame.type)) return fail("Invalid client event");
    if (
      [
        "computer.flush",
        "audio.clear",
        "computer.input.nack",
        "annotations.clear",
        "tool.result",
      ].includes(frame.type)
    ) {
      const result = codec.fromClient(frame);
      return {
        upstream: result.upstream,
        downstream: result.downstream.map(e => error(String(e.message))),
      };
    }
    if (frame.type !== "conversation.item.create" || !obj(frame.item))
      return fail("Expected conversation.item.create");
    const item = frame.item;
    let result: SkydiveClientResult;
    if (
      item.type === "message" &&
      item.role === "user" &&
      Array.isArray(item.content) &&
      item.content.length &&
      item.content.every(c => obj(c) && c.type === "input_text" && string(c.text))
    ) {
      result = codec.fromClient({
        type: "input.text",
        event_id: frame.event_id,
        text: item.content.map(c => c.text).join(""),
      });
    } else if (
      item.type === "function_call_output" &&
      string(item.call_id) &&
      string(item.output)
    ) {
      if (externalCalls.has(item.call_id)) {
        result = codec.fromClient({
          type: "tool.result",
          call_id: item.call_id,
          output: item.output,
        });
        return {
          upstream: result.upstream,
          downstream: result.downstream.map(e => error(String(e.message))),
        };
      }
      let output: unknown;
      try {
        output = JSON.parse(item.output);
      } catch {
        return fail("Expected a JSON computer action result");
      }
      if (!obj(output)) return fail("Expected a computer action result");
      result = codec.fromClient({
        type: "computer.result",
        command_id: item.call_id,
        status: output.status,
        code: output.code,
        held_modifiers: output.held_modifiers,
        timestamp: Math.floor((performance.now() - start) * 1000),
      });
    } else return fail("Expected user text or computer_action output");
    return {
      upstream: result.upstream,
      downstream: result.downstream.map(e => error(String(e.message))),
    };
  }
  return { fromProvider, fromClient };
}
