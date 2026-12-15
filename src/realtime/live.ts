import { functionCallEvents } from "./function-call";
/** Transport-independent adapter for Codex Live V3 sideband, not the older Live API. */
export type Frame = Record<string, unknown>;
export type CanonicalLiveEvent =
  | { kind: "session"; updated: boolean; session: Frame }
  | { kind: "transcript"; role: "user" | "assistant"; text: string; id?: string }
  | { kind: "turn_done"; role: "user" | "assistant"; text: string; id?: string }
  | { kind: "audio"; audio: string }
  | { kind: "delegation"; id: string; text: string }
  | { kind: "error"; error: Frame }
  | { kind: "closed" }
  | { kind: "reflection"; frame: Frame }
  | { kind: "unknown"; frame: Frame }
  | { kind: "invalid"; message: string };

const object = (v: unknown): Frame | undefined =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Frame) : undefined;
const str = (v: unknown): v is string => typeof v === "string";

/** Decode only shapes established by Codex's frameless-bidi parser; unknown frames stay accessible. */
export function decodeLiveEvent(frame: Frame): CanonicalLiveEvent {
  const item = object(frame.item);
  switch (frame.type) {
    case "session.started":
    case "session.updated": {
      const session = object(frame.session);
      return session
        ? { kind: "session", updated: frame.type === "session.updated", session }
        : { kind: "invalid", message: "Missing session" };
    }
    case "input_transcript.added":
    case "output_transcript.added":
      return item && str(item.text)
        ? {
            kind: "transcript",
            role: frame.type === "input_transcript.added" ? "user" : "assistant",
            text: item.text,
            ...(str(item.id) ? { id: item.id } : {}),
          }
        : { kind: "invalid", message: "Missing transcript text" };
    case "turn.done": {
      const turn = object(frame.turn);
      return turn && (turn.role === "user" || turn.role === "assistant") && str(turn.transcript)
        ? {
            kind: "turn_done",
            role: turn.role,
            text: turn.transcript,
            ...(str(turn.id) ? { id: turn.id } : {}),
          }
        : { kind: "invalid", message: "Invalid turn" };
    }
    // A WebRTC sideband also receives continuous reflected PCM (including
    // silence) and timeline snapshots. Media already travels over the peer.
    // Do not manufacture assistant turns or duplicate transcript fragments.
    case "session.input_audio.append":
    case "session.output_audio.delta":
    case "turn.created":
    case "turn.delta":
    case "session.usage.updated":
    case "session.context.appended":
    case "delegation.context.appended":
      return { kind: "reflection", frame };
    case "session.closed":
      return { kind: "closed" };
    case "output_audio.delta":
      return str(frame.audio)
        ? { kind: "audio", audio: frame.audio }
        : { kind: "invalid", message: "Missing audio" };
    case "delegation.created": {
      if (
        !item ||
        item.type !== "delegation" ||
        item.target !== "client" ||
        !str(item.id) ||
        !item.id ||
        !Array.isArray(item.content)
      )
        return { kind: "invalid", message: "Invalid client delegation" };
      const parts = item.content
        .map(object)
        .filter((p): p is Frame => !!p && p.type === "input_text" && str(p.text));
      return { kind: "delegation", id: item.id, text: parts.map(p => p.text as string).join("") };
    }
    case "error": {
      const message = str(frame.message)
        ? frame.message
        : str(frame.error)
          ? frame.error
          : undefined;
      const error = message !== undefined ? { type: "server_error", message } : object(frame.error);
      return error
        ? { kind: "error", error }
        : { kind: "invalid", message: "Missing provider error" };
    }
    default:
      return { kind: "unknown", frame };
  }
}

function chunks(text: string): string[] {
  const out: string[] = [];
  let part = "",
    size = 0;
  const encoder = new TextEncoder();
  for (const char of text) {
    const bytes = encoder.encode(char).length;
    if (size + bytes > 500) {
      out.push(part);
      part = "";
      size = 0;
    }
    part += char;
    size += bytes;
  }
  if (part || !out.length) out.push(part);
  return out;
}

/** Each instance belongs to one sideband session. Synthetic GA response IDs are session-local.
 * start() is for an uninitialized V3 transport only. WebRTC sessions are already initialized. Live owns turns; response.create,
 * response.cancel, buffer commit/clear, arbitrary tools and format changes are unsupported.
 * The caller transports returned frames in order and owns socket/media lifetimes.
 */
export function createLiveTranslator(options: {
  model: string;
  sessionId: string;
  instructions?: string;
  initialItems?: { role: "user" | "developer" | "assistant"; text: string }[];
  delegationAckFiller?: boolean;
  /** Also deliver untouched provider frames as live.event, including reflections. */
  emitNativeEvents?: boolean;
}) {
  let seq = 0,
    started = false,
    closed = false,
    sessionReported = false,
    inputId: string | undefined;
  let output: { responseId: string; itemId: string; audio: boolean } | undefined;
  const pending = new Set<string>();
  const seen = new Set<string>();
  const id = (prefix: string) => `${prefix}_${options.sessionId}_${++seq}`;
  const event = (type: string, fields: Frame = {}): Frame => ({
    type,
    event_id: id("evt"),
    ...fields,
  });
  const error = (message: string, request?: Frame) =>
    event("error", {
      error: {
        type: "invalid_request_error",
        code: "unsupported_event",
        message,
        ...(str(request?.event_id) ? { event_id: request.event_id } : {}),
      },
    });
  const session = () => ({
    id: options.sessionId,
    object: "realtime.session",
    type: "realtime",
    model: options.model,
    output_modalities: ["audio"],
    ...(options.instructions !== undefined ? { instructions: options.instructions } : {}),
  });
  const ensureOutput = (out: Frame[]) => {
    if (!output) {
      output = { responseId: id("resp"), itemId: id("item"), audio: false };
      out.push(
        event("response.created", {
          response: {
            object: "realtime.response",
            id: output.responseId,
            status: "in_progress",
            output: [],
          },
        })
      );
      const item = {
        id: output.itemId,
        type: "message",
        role: "assistant",
        status: "in_progress",
        content: [],
      };
      out.push(
        event("response.output_item.added", {
          response_id: output.responseId,
          output_index: 0,
          item,
        }),
        event("conversation.item.added", { item })
      );
      out.push(
        event("response.content_part.added", {
          response_id: output.responseId,
          item_id: output.itemId,
          output_index: 0,
          content_index: 0,
          part: { type: "output_audio", transcript: "" },
        })
      );
    }
    return output;
  };
  const refs = (o: NonNullable<typeof output>) => ({
    response_id: o.responseId,
    item_id: o.itemId,
    output_index: 0,
    content_index: 0,
  });
  const finish = (out: Frame[], text: string) => {
    const o = ensureOutput(out),
      r = refs(o);
    out.push(event("response.output_audio_transcript.done", { ...r, transcript: text }));
    if (o.audio) out.push(event("response.output_audio.done", r));
    const part = { type: "output_audio", transcript: text };
    const item = {
      id: o.itemId,
      type: "message",
      role: "assistant",
      status: "completed",
      content: [part],
    };
    out.push(
      event("response.content_part.done", { ...r, part }),
      event("conversation.item.done", { item }),
      event("response.output_item.done", { response_id: o.responseId, output_index: 0, item }),
      event("response.done", {
        response: {
          object: "realtime.response",
          id: o.responseId,
          status: "completed",
          output: [item],
        },
      })
    );
    output = undefined;
  };
  return {
    start(): Frame[] {
      if (started || closed || sessionReported) return [];
      started = true;
      return [
        {
          type: "session.update",
          session: {
            ...(options.instructions !== undefined ? { instructions: options.instructions } : {}),
            delegation: {
              type: "client",
              ...(options.delegationAckFiller !== undefined
                ? { ack_filler: options.delegationAckFiller }
                : {}),
            },
            ...(options.initialItems?.length
              ? {
                  initial_items: options.initialItems.map(item => ({
                    type: "message",
                    role: item.role,
                    content: [
                      {
                        type: item.role === "assistant" ? "output_text" : "input_text",
                        text: item.text,
                      },
                    ],
                  })),
                }
              : {}),
          },
        },
      ];
    },
    fromProvider(frame: Frame): Frame[] {
      if (closed) return [];
      const translated = translateProvider(frame);
      return options.emitNativeEvents
        ? [...translated, event("live.event", { frame })]
        : translated;
    },
    fromClient(frame: Frame): { upstream: Frame[]; downstream: Frame[] } {
      const reject = (message: string) => ({ upstream: [], downstream: [error(message, frame)] });
      if (closed) return reject("Live session has closed");
      if (frame.type === "session.close") {
        closed = true;
        pending.clear();
        seen.clear();
        output = undefined;
        return { upstream: [{ type: "session.close" }], downstream: [] };
      }
      if (frame.type === "speech.append") {
        if (!str(frame.text)) return reject("Invalid speech text");
        return {
          upstream: chunks(frame.text).map(text => ({
            type: "session.context.append",
            channel: "speakable",
            content: [{ type: "input_text", text }],
          })),
          downstream: [],
        };
      }
      if (frame.type === "delegation.progress" || frame.type === "delegation.complete") {
        if (!str(frame.call_id) || !pending.has(frame.call_id) || !str(frame.text))
          return reject("Unknown or invalid delegation output");
        if (frame.type === "delegation.complete") pending.delete(frame.call_id);
        return {
          upstream: chunks(frame.text).map(text => ({
            type: "delegation.context.append",
            delegation_item_id: frame.call_id,
            channel: frame.type === "delegation.progress" ? "commentary" : "speakable",
            content: [{ type: "input_text", text }],
          })),
          downstream: [],
        };
      }
      return translateClient(frame, reject);
    },
  };
  function translateProvider(frame: Frame): Frame[] {
    const e = decodeLiveEvent(frame),
      out: Frame[] = [];
    switch (e.kind) {
      case "session": {
        const type = sessionReported ? "session.updated" : "session.created";
        sessionReported = true;
        return [event(type, { session: session() })];
      }
      case "transcript":
        if (e.role === "user") {
          if (!inputId) {
            inputId = e.id || id("item");
            out.push(
              event("conversation.item.added", {
                item: {
                  id: inputId,
                  type: "message",
                  role: "user",
                  status: "in_progress",
                  content: [{ type: "input_audio" }],
                },
              })
            );
          }
          out.push(
            event("conversation.item.input_audio_transcription.delta", {
              item_id: inputId,
              content_index: 0,
              delta: e.text,
            })
          );
        } else {
          const o = ensureOutput(out);
          out.push(event("response.output_audio_transcript.delta", { ...refs(o), delta: e.text }));
        }
        return out;
      case "audio": {
        const o = ensureOutput(out);
        o.audio = true;
        out.push(event("response.output_audio.delta", { ...refs(o), delta: e.audio }));
        return out;
      }
      case "turn_done":
        if (e.role === "user") {
          const itemId = inputId ?? e.id ?? id("item");
          if (!inputId)
            out.push(
              event("conversation.item.added", {
                item: {
                  id: itemId,
                  type: "message",
                  role: "user",
                  status: "in_progress",
                  content: [{ type: "input_audio" }],
                },
              })
            );
          inputId = undefined;
          return [
            ...out,
            event("conversation.item.input_audio_transcription.completed", {
              item_id: itemId,
              content_index: 0,
              transcript: e.text,
            }),
            event("conversation.item.done", {
              item: {
                id: itemId,
                type: "message",
                role: "user",
                status: "completed",
                content: [{ type: "input_audio", transcript: e.text }],
              },
            }),
          ];
        }
        finish(out, e.text);
        return out;
      case "delegation": {
        if (seen.has(e.id)) return [];
        seen.add(e.id);
        pending.add(e.id);
        return functionCallEvents("delegate_task", e.id, { task: e.text }, id, event);
      }
      case "error":
        return [event("error", { error: e.error })];
      case "invalid":
        return [error(`Invalid Live event: ${e.message}`)];
      case "closed":
        closed = true;
        pending.clear();
        seen.clear();
        output = undefined;
        return [event("session.closed", { session: session() })];
      case "reflection":
        return [];
      case "unknown":
        return [error(`Unsupported Live event: ${String(frame.type)}`)];
    }
  }
  function translateClient(
    frame: Frame,
    reject: (message: string) => { upstream: Frame[]; downstream: Frame[] }
  ): { upstream: Frame[]; downstream: Frame[] } {
    if (frame.type === "input_audio_buffer.append") {
      if (
        !str(frame.audio) ||
        !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(frame.audio)
      )
        return reject("Invalid base64 audio");
      return { upstream: [{ type: "input_audio.append", audio: frame.audio }], downstream: [] };
    }
    if (frame.type === "conversation.item.create") {
      const item = object(frame.item);
      if (item?.type === "function_call_output") {
        if (!str(item.call_id) || !pending.has(item.call_id) || !str(item.output))
          return reject("Unknown or invalid delegation output");
        pending.delete(item.call_id);
        return {
          upstream: chunks(item.output).map(text => ({
            type: "delegation.context.append",
            delegation_item_id: item.call_id,
            channel: "speakable",
            content: [{ type: "input_text", text }],
          })),
          downstream: [],
        };
      }
      if (
        item?.type === "message" &&
        item.role === "user" &&
        Array.isArray(item.content) &&
        item.content.length &&
        item.content.every(p => object(p)?.type === "input_text" && str(object(p)?.text))
      ) {
        const text = item.content.map(p => object(p)?.text as string).join("");
        return {
          upstream: chunks(text).map(text => ({
            type: "session.context.append",
            content: [{ type: "input_text", text }],
          })),
          downstream: [],
        };
      }
      return reject("Only user input_text and pending delegate_task outputs are supported");
    }
    return reject(`Unsupported Realtime event: ${String(frame.type)}`);
  }
}
