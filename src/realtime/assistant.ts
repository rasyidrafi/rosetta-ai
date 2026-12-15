import type { Frame } from "./live";

export type AssistantTranscript = { item_id: string; content_index: number; role: "user" | "assistant"; text: string; final: boolean };
export type AssistantToolContext = { call_id: string; signal: AbortSignal; progress(text: string): Promise<void> };
export type AssistantTool = (args: Frame, context: AssistantToolContext) => Promise<unknown>;
export type AssistantOptions = {
  send(event: Frame): void | Promise<void>;
  tools?: Record<string, AssistantTool>;
  delegate_task?: AssistantTool;
  computer_action?: AssistantTool;
  onTranscript?(timeline: AssistantTranscript[]): void;
  timeline?: AssistantTranscript[];
};

/** Consume GA events for one session; the application owns transport and persistence. */
export function createRealtimeAssistant(options: AssistantOptions) {
  const timeline = (options.timeline ?? []).map(item => ({ ...item }));
  const calls = new Map<string, AbortController>();
  const seen = new Set<string>();
  let closed = false;
  const snapshot = () => timeline.map(item => ({ ...item }));
  const update = (event: Frame, role: "user" | "assistant", final: boolean) => {
    const text = final ? event.transcript : event.delta;
    if (typeof event.item_id !== "string" || typeof text !== "string") return;
    const index = typeof event.content_index === "number" ? event.content_index : 0;
    let item = timeline.find(t => t.item_id === event.item_id && t.content_index === index && t.role === role);
    if (!item) {
      item = { item_id: event.item_id, content_index: index, role, text: "", final: false };
      timeline.push(item);
    }
    if (item.final) return;
    item.text = final ? text : item.text + text;
    item.final = final;
    options.onTranscript?.(snapshot());
  };
  const cancel = (id: string) => {
    const controller = calls.get(id);
    if (controller) { calls.delete(id); controller.abort(); }
  };
  const close = () => {
    if (closed) return;
    closed = true;
    for (const id of calls.keys()) cancel(id);
  };
  return {
    timeline: snapshot,
    /** Finalized messages for createLiveTranslator({ initialItems }); limits are total UTF-16 characters and item count. */
    initialItems({ maxItems = 50, maxChars = 12000 }: { maxItems?: number; maxChars?: number } = {}) {
      const count = Number.isFinite(maxItems) ? Math.max(0, Math.floor(maxItems)) : 0;
      let remaining = Number.isFinite(maxChars) ? Math.max(0, Math.floor(maxChars)) : 0;
      const result: { role: "user" | "assistant"; text: string }[] = [];
      for (let i = timeline.length - 1; i >= 0 && result.length < count && remaining > 0; i--) {
        const item = timeline[i];
        if (!item.final || !item.text) continue;
        const text = item.text.slice(-remaining);
        result.unshift({ role: item.role, text });
        remaining -= text.length;
      }
      return result;
    },
    cancel,
    close,
    /** Await tool completion, but process new events concurrently to allow cancellation. */
    async handle(event: Frame): Promise<void> {
      if (closed) return;
      switch (event.type) {
        case "conversation.item.input_audio_transcription.delta": update(event, "user", false); return;
        case "conversation.item.input_audio_transcription.completed": update(event, "user", true); return;
        case "response.output_audio_transcript.delta": update(event, "assistant", false); return;
        case "response.output_audio_transcript.done": update(event, "assistant", true); return;
        case "computer.cancelled":
          if (typeof event.call_id === "string") { seen.add(event.call_id); cancel(event.call_id); }
          return;
        case "session.closed": close(); return;
        case "tool.call":
          if (!options.tools) return;
          break;
        case "response.function_call_arguments.done": break;
        default: return;
      }
      const id = event.call_id, name = event.name;
      const external = event.type === "tool.call";
      if (typeof id !== "string" || !id || typeof name !== "string" || seen.has(id)) return;
      if (!external && name !== "delegate_task" && name !== "computer_action") return;
      seen.add(id);
      const controller = new AbortController();
      calls.set(id, controller);
      let output: string;
      try {
        const args: unknown = typeof event.arguments === "string" ? JSON.parse(event.arguments) : external ? event.arguments ?? {} : undefined;
        if (!args || typeof args !== "object" || Array.isArray(args)) throw new Error("Function arguments must be an object");
        const callback = external
          ? options.tools && Object.prototype.hasOwnProperty.call(options.tools, name) ? options.tools[name] : undefined
          : name === "delegate_task" ? options.delegate_task : options.computer_action;
        if (!callback) throw new Error(`No callback configured for ${name}`);
        const value = await callback(args as Frame, {
          call_id: id, signal: controller.signal,
          async progress(text) {
            if (!external && name === "delegate_task" && !closed && calls.get(id) === controller && !controller.signal.aborted)
              await options.send({ type: "delegation.progress", call_id: id, text });
          },
        });
        output = typeof value === "string" && name === "delegate_task" ? value : JSON.stringify(value) ?? "null";
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        output = JSON.stringify(name === "computer_action" ? { status: "failed", code: "error", error: message } : { error: message });
      }
      if (closed || calls.get(id) !== controller || controller.signal.aborted) return;
      calls.delete(id);
      await options.send({ type: "conversation.item.create", item: { type: "function_call_output", call_id: id, output } });
    },
  };
}
