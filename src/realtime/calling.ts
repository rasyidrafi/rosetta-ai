import { connectRealtime, type RealtimeBrowserOptions } from "./browser";
import { createRealtimeAssistant, type AssistantOptions, type AssistantTranscript } from "./assistant";
import type { Frame } from "./live";

type Session = RealtimeBrowserOptions["session"];
type Connection = Awaited<ReturnType<typeof connectRealtime>>;
export type CallingOptions = {
  baseURL: string;
  issueSecret(session: Session, signal: AbortSignal): Promise<string>;
  timeline?: AssistantTranscript[];
  onTranscript?: AssistantOptions["onTranscript"];
  tools?: AssistantOptions["tools"];
  delegate_task?: AssistantOptions["delegate_task"];
  computer_action?: AssistantOptions["computer_action"];
  onEvent?: (event: Frame) => void;
  onTrack?: RealtimeBrowserOptions["onTrack"];
};
export type CallingTarget = {
  session: Session;
  tracks: RealtimeBrowserOptions["tracks"];
};

/** Owns one call at a time. The caller owns media tracks and secret issuance. */
export function createRealtimeCalling(options: CallingOptions) {
  let timeline = (options.timeline ?? []).map(item => ({ ...item }));
  let active: { connection: Connection; assistant: ReturnType<typeof createRealtimeAssistant>; model: string } | undefined;
  let starting: AbortController | undefined;
  let queue = Promise.resolve();
  let ended = false;
  const enqueue = <T>(operation: () => Promise<T>): Promise<T> => {
    const result = queue.then(operation);
    queue = result.then(() => {}, () => {});
    return result;
  };
  const stop = async () => {
    const previous = active;
    active = undefined;
    if (previous) {
      timeline = previous.assistant.timeline();
      previous.assistant.close();
      await previous.connection.close();
    }
  };
  const current = () => {
    if (!active) throw new Error("No realtime call is connected");
    return active.connection;
  };
  return {
    timeline: () => (active?.assistant.timeline() ?? timeline).map(item => ({ ...item })),
    switch(target: CallingTarget): Promise<void> {
      starting?.abort();
      return enqueue(async () => {
        if (ended) throw new Error("Calling helper is closed");
        await stop();
        if (ended) throw new Error("Calling helper is closed");
        const controller = new AbortController();
        starting = controller;
        let connection: Connection | undefined;
        const pending: Frame[] = [];
        const assistant = createRealtimeAssistant({
          timeline,
          tools: options.tools,
          delegate_task: options.delegate_task,
          computer_action: options.computer_action,
          onTranscript: options.onTranscript,
          send: event => { if (connection) connection.send(event); else pending.push(event); },
        });
        const history = assistant.initialItems();
        const session: Session = { ...target.session };
        const model = session.model.replace(/^codex\//, "");
        if (model === "gpt-live-1.1-codex" && history.length) {
          const items = history.map(item => ({ type: "message", role: item.role, content: [{ type: item.role === "assistant" ? "output_text" : "input_text", text: item.text }] }));
          session.initial_items = [...(Array.isArray(session.initial_items) ? session.initial_items : []), ...items].slice(-128);
        } else if (model === "skydive" && history.length) {
          const context = history.map(item => `${item.role}: ${item.text}`).join("\n");
          session.prompt = [typeof session.prompt === "string" ? session.prompt : "", `Previous conversation:\n${context}`].filter(Boolean).join("\n\n");
        }
        try {
          const cancelled = new Promise<never>((_, reject) => controller.signal.addEventListener("abort", () => reject(new DOMException("Connection cancelled", "AbortError")), { once: true }));
          const secret = await Promise.race([options.issueSecret(session, controller.signal), cancelled]);
          if (controller.signal.aborted) throw new DOMException("Connection cancelled", "AbortError");
          connection = await connectRealtime({
            baseURL: options.baseURL, clientSecret: secret, session, tracks: target.tracks,
            skydiveFormat: "openai", signal: controller.signal, onTrack: options.onTrack,
            onEvent: event => { options.onEvent?.(event); void assistant.handle(event).catch(() => { void connection?.close(); }); },
          });
          if (controller.signal.aborted || ended) {
            await connection.close();
            throw new DOMException("Connection cancelled", "AbortError");
          }
          active = { connection, assistant, model };
          if (model.startsWith("gpt-realtime")) {
            for (const item of history) connection.send({ type: "conversation.item.create", item: { type: "message", role: item.role, content: [{ type: item.role === "assistant" ? "output_text" : "input_text", text: item.text }] } });
          }
          for (const event of pending) connection.send(event);
          const established = active;
          void connection.closed.then(() => {
            if (active === established) {
              timeline = assistant.timeline();
              assistant.close();
              active = undefined;
            }
          });
        } catch (error) {
          if (active?.connection === connection) active = undefined;
          assistant.close();
          if (connection) await connection.close();
          throw error;
        } finally {
          if (starting === controller) starting = undefined;
        }
      });
    },
    send(event: Frame) { current().send(event); },
    text(text: string) {
      const connection = current();
      connection.send({ type: "conversation.item.create", item: { type: "message", role: "user", content: [{ type: "input_text", text }] } });
      // Live owns its turns; GA needs an explicit response request. Skydive translates the item itself.
      const model = active!.model;
      if (model.startsWith("gpt-realtime")) connection.send({ type: "response.create" });
    },
    setMuted(value: boolean) { return current().setMuted(value); },
    startSpeaking() { return current().setMuted(false); },
    stopSpeaking() { return current().setMuted(true); },
    replaceAudioTrack(track: MediaStreamTrack | null) { return current().replaceAudioTrack(track); },
    replaceVideoTrack(track: MediaStreamTrack) { return current().replaceVideoTrack(track); },
    close(): Promise<void> {
      ended = true;
      starting?.abort();
      return enqueue(stop);
    },
  };
}
