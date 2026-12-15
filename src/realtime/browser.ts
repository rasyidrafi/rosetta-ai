import {
  createSkydiveRealtimeTranslator,
  createSkydiveTranslator,
  type SkydiveFrame,
} from "./skydive";

export type RealtimeBrowserOptions = {
  baseURL: string;
  clientSecret: string;
  session: { type: "realtime"; model: string; [key: string]: unknown };
  skydiveFormat?: "openai" | "canonical";
  tracks: { video?: MediaStreamTrack; audio?: MediaStreamTrack };
  onEvent: (event: SkydiveFrame) => void;
  onTrack?: (event: RTCTrackEvent) => void;
  signal?: AbortSignal;
};

export type RealtimeDisconnectReason =
  | { type: "hangup" | "aborted" | "timeout" | "screen-ended" | "transport-error" | "application-error" }
  | { type: "peer"; state: RTCPeerConnectionState }
  | { type: "socket"; code?: number; reason?: string }
  | { type: "session.closed"; event: SkydiveFrame };

/**
 * Connect using a short-lived secret obtained from your backend. Tracks must be
 * supplied by the caller; this helper never captures media or executes actions.
 *
 * const call = await connectRealtime({baseURL, clientSecret, session:
 *   {type:'realtime', model:'skydive'}, tracks:{video:screenTrack}, onEvent});
 * call.send({type:'input.text', text:'Hello'});
 * // Report computer.call results with call.send({type:'computer.result', ...}).
 * await call.close();
 */
export async function connectRealtime(options: RealtimeBrowserOptions) {
  const base = new URL(options.baseURL);
  if (
    !/^https?:$/.test(base.protocol) ||
    !base.pathname.replace(/\/$/, "").endsWith("/v1") ||
    base.search ||
    base.hash ||
    base.username ||
    base.password
  )
    throw new Error("baseURL must end in /v1");
  if (!options.clientSecret || options.session.type !== "realtime" || !options.session.model)
    throw new Error("A temporary secret and realtime session model are required");
  const standard = options.session.model.replace(/^codex\//, "").startsWith("gpt-realtime");
  const skydive = ["skydive", "codex/skydive"].includes(options.session.model);
  if (skydive && options.tracks.video?.kind !== "video")
    throw new Error("Skydive requires a video track");
  if (options.tracks.audio && options.tracks.audio.kind !== "audio")
    throw new Error("Expected an audio track");
  if (options.tracks.video && options.tracks.video.kind !== "video")
    throw new Error("Expected a video track");
  if (!skydive && options.tracks.video) throw new Error("Video requires Skydive");
  const root = base.href.replace(/\/$/, "");
  const abort = new AbortController();
  const pc = new RTCPeerConnection();
  let notifyClosed!: () => void;
  const closed = new Promise<void>(resolve => {
    notifyClosed = resolve;
  });
  let notifyDisconnected!: (reason: RealtimeDisconnectReason) => void;
  const disconnected = new Promise<RealtimeDisconnectReason>(resolve => {
    notifyDisconnected = resolve;
  });
  let ws: WebSocket | undefined;
  let dc: RTCDataChannel | undefined;
  let location: string | undefined;
  let closing: Promise<void> | undefined;
  let released = false;
  let videoTrack = options.tracks.video;
  let audioTrack = options.tracks.audio;
  let muted = false;
  let audioSender: RTCRtpSender;
  let videoSender: RTCRtpSender | undefined;
  let audioChange = Promise.resolve();
  let videoChange = Promise.resolve();
  const release = () => {
    if (!location || released) return Promise.resolve();
    released = true;
    return fetch(location + "/hangup", {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(5000),
      headers: { Authorization: `Bearer ${options.clientSecret}` },
    }).then(
      () => undefined,
      () => undefined
    );
  };
  const ready = new EventTarget();
  let sessionReady = false;
  const translator = skydive
    ? options.skydiveFormat === "openai"
      ? createSkydiveRealtimeTranslator()
      : createSkydiveTranslator()
    : undefined;
  const finish = (reason: RealtimeDisconnectReason): Promise<void> => {
    if (closing) return release().then(() => closing);
    closing = Promise.resolve();
    clearTimeout(timeout);
    abort.abort();
    options.signal?.removeEventListener("abort", cancelled);
    videoTrack?.removeEventListener("ended", screenEnded);
    dc?.close();
    // A claimed socket owns the call. Closing it already schedules hangup.
    if (ws?.readyState === WebSocket.OPEN) released = true;
    ws?.close();
    pc.close();
    notifyClosed();
    notifyDisconnected(reason);
    closing = release();
    return closing;
  };
  const close = () => finish({ type: "hangup" });
  const timeout = setTimeout(() => void finish({ type: "timeout" }), 45_000);
  const cancelled = () => {
    void finish({ type: "aborted" });
  };
  const screenEnded = () => void finish({ type: "screen-ended" });
  const screenIsEnded = (track: MediaStreamTrack) => track.readyState === "ended";
  options.signal?.addEventListener("abort", cancelled, { once: true });
  const check = () => {
    if (abort.signal.aborted || options.signal?.aborted)
      throw new DOMException("Connection cancelled", "AbortError");
  };
  const wait = (target: EventTarget, success: string, failure: string[], ready: () => boolean) =>
    new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        target.removeEventListener(success, onSuccess);
        failure.forEach(e => target.removeEventListener(e, onFailure));
        abort.signal.removeEventListener("abort", onAbort);
      };
      const onSuccess = () => {
        if (ready()) {
          cleanup();
          resolve();
        }
      };
      const onFailure = () => {
        cleanup();
        reject(new Error("Realtime transport failed"));
      };
      const onAbort = () => {
        cleanup();
        reject(new DOMException("Connection cancelled", "AbortError"));
      };
      target.addEventListener(success, onSuccess);
      failure.forEach(e => target.addEventListener(e, onFailure));
      abort.signal.addEventListener("abort", onAbort, { once: true });
      if (abort.signal.aborted) onAbort();
      else onSuccess();
    });
  const sendFrames = (frames: SkydiveFrame[]) => {
    if (frames.length && (!dc || dc.readyState !== "open"))
      throw new Error("Realtime data channel is not open");
    frames.forEach(frame => dc!.send(JSON.stringify(frame)));
  };
  const dispatch = (callback: () => unknown) => {
    try {
      const result = callback();
      if (result instanceof Promise) void result.catch(() => finish({ type: "application-error" }));
    } catch (error) {
      void finish({ type: "application-error" });
      throw error;
    }
  };
  const receive = (data: unknown) => {
    if (abort.signal.aborted) return;
    let events: SkydiveFrame[];
    try {
      const frame: unknown = typeof data === "string" ? JSON.parse(data) : null;
      if (!frame || typeof frame !== "object" || Array.isArray(frame))
        throw new Error("Invalid event");
      events = translator
        ? translator.fromProvider(frame as SkydiveFrame)
        : [frame as SkydiveFrame];
    } catch {
      void finish({ type: "transport-error" });
      dispatch(() =>
        options.onEvent({ type: "transport.error", message: "Invalid realtime message" })
      );
      return;
    }
    for (const item of events) {
      if (abort.signal.aborted) break;
      if (item.type === "session.created") {
        sessionReady = true;
        ready.dispatchEvent(new Event("ready"));
      }
      if (item.type === "session.closed") void finish({ type: "session.closed", event: item });
      dispatch(() => options.onEvent(item));
      try {
        if (translator && item.type === "computer.cancelled")
          sendFrames(translator.fromClient({ type: "computer.flush" }).upstream);
      } catch (error) {
        void close();
        throw error;
      }
    }
  };
  try {
    check();
    pc.ontrack = event => dispatch(() => options.onTrack?.(event));
    pc.onconnectionstatechange = () => {
      if (["failed", "closed", "disconnected"].includes(pc.connectionState))
        void finish({ type: "peer", state: pc.connectionState });
    };
    audioSender = pc.addTransceiver(options.tracks.audio ?? "audio", { direction: "sendrecv" }).sender;
    if (options.tracks.video) {
      options.tracks.video.addEventListener("ended", screenEnded, { once: true });
      if (options.tracks.video.readyState === "ended") throw new Error("Screen sharing has ended");
      const transceiver = pc.addTransceiver(options.tracks.video, { direction: "sendonly" });
      videoSender = transceiver.sender;
      if (skydive) {
        const codecs =
          RTCRtpSender.getCapabilities("video")?.codecs.filter(c =>
            ["video/h264", "video/rtx"].includes(c.mimeType.toLowerCase())
          ) ?? [];
        if (!codecs.some(c => c.mimeType.toLowerCase() === "video/h264"))
          throw new Error("H.264 is unavailable");
        transceiver.setCodecPreferences(codecs);
      }
    }
    if (translator || standard) {
      dc = standard
        ? pc.createDataChannel("oai-events")
        : pc.createDataChannel("", { negotiated: true, id: 0, ordered: true });
      dc.onclose = () => {
        void finish({ type: "transport-error" });
      };
      dc.onerror = () => {
        void finish({ type: "transport-error" });
      };
      dc.onmessage = event => receive(event.data);
    }
    await pc.setLocalDescription(await pc.createOffer());
    check();
    await wait(pc, "icegatheringstatechange", [], () => pc.iceGatheringState === "complete");
    check();
    if (!pc.localDescription?.sdp) throw new Error("Missing local SDP");
    const body = new FormData();
    body.append("sdp", pc.localDescription.sdp);
    body.append("session", JSON.stringify(options.session));
    const response = await fetch(`${root}/realtime/calls`, {
      method: "POST",
      headers: { Authorization: `Bearer ${options.clientSecret}` },
      redirect: "error",
      body,
      signal: abort.signal,
    });
    const header = response.headers.get("Location");
    if (header) {
      const url = new URL(header, `${root}/realtime/calls`);
      if (
        url.origin !== base.origin ||
        !url.pathname.startsWith(`${base.pathname.replace(/\/$/, "")}/realtime/calls/`) ||
        url.search ||
        url.hash
      )
        throw new Error("Invalid call location");
      location = url.href.replace(/\/$/, "");
    }
    if (!response.ok || !location)
      throw new Error(
        response.status === 409
          ? "All realtime accounts are busy"
          : "Realtime call setup failed (HTTP " + response.status + ")"
      );
    check();
    const callId = decodeURIComponent(new URL(location).pathname.split("/").pop()!);
    if (!callId || callId.includes("/")) throw new Error("Invalid call ID");
    const answer = await response.text();
    check();
    const wsURL = new URL(`${root}/realtime`);
    wsURL.protocol = base.protocol === "https:" ? "wss:" : "ws:";
    wsURL.searchParams.set("call_id", callId);
    if (!dc) wsURL.searchParams.set("format", "openai");
    ws = new WebSocket(wsURL.href, ["realtime", `openai-insecure-api-key.${options.clientSecret}`]);
    ws.onclose = event => {
      void finish({ type: "socket", code: event?.code, reason: event?.reason });
    };
    ws.onerror = () => {
      void finish({ type: "transport-error" });
    };
    if (!dc) ws.onmessage = event => receive(event.data);
    await wait(ws, "open", ["error", "close"], () => ws?.readyState === WebSocket.OPEN);
    released = true;
    check();
    await pc.setRemoteDescription({ type: "answer", sdp: answer });
    check();
    await wait(ready, "ready", [], () => sessionReady);
    check();
    clearTimeout(timeout);
    return {
      peerConnection: pc,
      closed,
      disconnected,
      setMuted(value: boolean): Promise<void> {
        const change = audioChange.then(async () => {
          check();
          await audioSender.replaceTrack(value ? null : audioTrack ?? null);
          check();
          muted = value;
        });
        audioChange = change.catch(() => {});
        return change;
      },
      replaceAudioTrack(track: MediaStreamTrack | null): Promise<void> {
        if (track && (track.kind !== "audio" || track.readyState === "ended"))
          return Promise.reject(new Error("Expected a live audio track"));
        const change = audioChange.then(async () => {
          check();
          if (!muted) await audioSender.replaceTrack(track);
          check();
          audioTrack = track ?? undefined;
        });
        audioChange = change.catch(() => {});
        return change;
      },
      replaceVideoTrack(track: MediaStreamTrack): Promise<void> {
        if (!videoSender) return Promise.reject(new Error("Video requires an existing Skydive video track"));
        if (track.kind !== "video" || track.readyState === "ended")
          return Promise.reject(new Error("Expected a live video track"));
        const change = videoChange.then(async () => {
          check();
          if (track.readyState === "ended") throw new Error("Screen sharing has ended");
          await videoSender!.replaceTrack(track);
          check();
          videoTrack?.removeEventListener("ended", screenEnded);
          videoTrack = track;
          track.addEventListener("ended", screenEnded, { once: true });
          if (screenIsEnded(track)) screenEnded();
        });
        videoChange = change.catch(() => {});
        return change;
      },
      send(event: SkydiveFrame) {
        check();
        if (translator) {
          const result = translator.fromClient(event);
          sendFrames(result.upstream);
          result.downstream.forEach(item => dispatch(() => options.onEvent(item)));
        } else if (standard) sendFrames([event]);
        else {
          if (ws?.readyState !== WebSocket.OPEN) throw new Error("Realtime WebSocket is not open");
          ws.send(JSON.stringify(event));
        }
      },
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
export * from "./calling";
