import { connectRealtime } from "../browser";

class Peer extends EventTarget {
  static last: Peer;
  static gather = false;
  iceGatheringState = "complete";
  connectionState = "new";
  localDescription = { sdp: "offer-complete" };
  onconnectionstatechange?: () => void;
  ontrack?: unknown;
  channel = {
    readyState: "open",
    send: jest.fn(),
    close: jest.fn(),
    onmessage: null as null | ((e: { data: string }) => void),
    onclose: null,
    onerror: null,
  };
  remote = jest.fn(async () => {});
  createDataChannel = jest.fn(() => this.channel);
  addTransceiver = jest.fn(() => ({ setCodecPreferences: jest.fn() }));
  createOffer = jest.fn(async () => ({}));
  setLocalDescription = jest.fn(async () => {
    if (Peer.gather) this.iceGatheringState = "gathering";
  });
  setRemoteDescription = this.remote;
  close = jest.fn();
  constructor() {
    super();
    Peer.last = this;
  }
}
class Socket extends EventTarget {
  static OPEN = 1;
  static last: Socket;
  readyState = 0;
  onclose?: () => void;
  onerror?: () => void;
  onmessage?: (event: { data: string }) => void;
  send = jest.fn();
  close = jest.fn();
  constructor(
    public url: string,
    public protocols: string[]
  ) {
    super();
    Socket.last = this;
  }
  open() {
    this.readyState = 1;
    this.dispatchEvent(new Event("open"));
  }
}
const event = jest.fn();
const video = Object.assign(new EventTarget(), { kind: "video" }) as MediaStreamTrack;
const opts = {
  baseURL: "https://gateway.test/v1",
  clientSecret: "temporary",
  session: { type: "realtime" as const, model: "skydive" },
  tracks: { video },
  onEvent: event,
};
let request: jest.Mock;
beforeEach(() => {
  jest.clearAllMocks();
  Object.assign(globalThis, {
    RTCPeerConnection: Peer,
    WebSocket: Socket,
    RTCRtpSender: { getCapabilities: () => ({ codecs: [{ mimeType: "video/H264" }] }) },
  });
  request = jest.fn(async (url: string) =>
    url.endsWith("/hangup")
      ? new Response("", { status: 200 })
      : new Response("answer", { status: 201, headers: { Location: "/v1/realtime/calls/call-1" } })
  );
  globalThis.fetch = request;
});
async function socketReady() {
  for (let i = 0; i < 20 && !Socket.last; i++) await new Promise(resolve => setTimeout(resolve, 0));
}
afterEach(() => {
  Socket.last = undefined as unknown as Socket;
});

test("negotiates the Freefall channel, waits for lease and translates events", async () => {
  const pending = connectRealtime(opts);
  await socketReady();
  expect(Peer.last.createDataChannel).toHaveBeenCalledWith("", {
    negotiated: true,
    id: 0,
    ordered: true,
  });
  expect(Peer.last.remote).not.toHaveBeenCalled();
  expect(Socket.last.url).toBe("wss://gateway.test/v1/realtime?call_id=call-1");
  expect(Socket.last.protocols).toEqual(["realtime", "openai-insecure-api-key.temporary"]);
  const form = request.mock.calls[0][1].body as FormData;
  expect(form.get("sdp")).toBe("offer-complete");
  expect(JSON.parse(form.get("session") as string)).toEqual(opts.session);
  Socket.last.open();
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(Peer.last.remote).toHaveBeenCalledWith({ type: "answer", sdp: "answer" });
  Peer.last.channel.onmessage!({
    data: JSON.stringify({ type: "session.created", session: { id: "s" } }),
  });
  const call = await pending;
  call.send({ type: "input.text", text: "hello" });
  expect(JSON.parse(Peer.last.channel.send.mock.calls[0][0])).toMatchObject({
    type: "input.text.append",
    text: "hello",
  });
  expect(event).toHaveBeenCalledWith(expect.objectContaining({ type: "session.created" }));
  Peer.last.channel.onmessage!({ data: JSON.stringify({ type: "session.closed" }) });
  expect(Peer.last.close).toHaveBeenCalled();
  await call.close();
  expect(request).toHaveBeenCalledTimes(1);
});

test("lease closure and cancellation release the call", async () => {
  const controller = new AbortController();
  const pending = connectRealtime({ ...opts, signal: controller.signal });
  await socketReady();
  controller.abort();
  await expect(pending).rejects.toThrow();
  expect(Peer.last.close).toHaveBeenCalled();
  expect(request.mock.calls.filter(([url]) => url.endsWith("/hangup"))).toHaveLength(1);
});

test("live uses openai sideband and sends standard events", async () => {
  const pending = connectRealtime({
    ...opts,
    session: { type: "realtime", model: "codex/gpt-live-1.1-codex" },
    tracks: { audio: { kind: "audio" } as MediaStreamTrack },
  });
  await socketReady();
  expect(Socket.last.url).toContain("call_id=call-1&format=openai");
  Socket.last.open();
  let connected = false;
  void pending.then(() => {
    connected = true;
  });
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(connected).toBe(false);
  Socket.last.onmessage!({ data: JSON.stringify({ type: "session.created" }) });
  const call = await pending;
  call.send({ type: "response.create" });
  expect(Socket.last.send).toHaveBeenCalledWith('{"type":"response.create"}');
  Socket.last.onmessage!({ data: JSON.stringify({ type: "session.closed" }) });
  await call.closed;
  expect(Peer.last.close).toHaveBeenCalled();
});

test("waits for ICE gathering before posting and cleans up a failed lease", async () => {
  Peer.gather = true;
  try {
    const pending = connectRealtime(opts);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(request).not.toHaveBeenCalled();
    Peer.last.iceGatheringState = "complete";
    Peer.last.dispatchEvent(new Event("icegatheringstatechange"));
    await socketReady();
    Socket.last.dispatchEvent(new Event("error"));
    await expect(pending).rejects.toThrow();
    expect(request.mock.calls.filter(([url]) => url.endsWith("/hangup"))).toHaveLength(1);
  } finally {
    Peer.gather = false;
  }
});

test("flushes buffered results after a command cancellation", async () => {
  const pending = connectRealtime(opts);
  await socketReady();
  Socket.last.open();
  const receive = (frame: object) => Peer.last.channel.onmessage!({ data: JSON.stringify(frame) });
  receive({ type: "session.created" });
  const call = await pending;
  receive({
    type: "computer.commands",
    batch_seq: 1,
    updates: [
      { op: "ready", command_id: "a", command: { type: "click" } },
      { op: "ready", command_id: "b", command: { type: "click" } },
    ],
  });
  call.send({ type: "computer.result", command_id: "b", status: "succeeded", timestamp: 1 });
  expect(Peer.last.channel.send).not.toHaveBeenCalled();
  receive({
    type: "computer.commands",
    batch_seq: 2,
    updates: [{ op: "cancelled", command_id: "a" }],
  });
  expect(JSON.parse(Peer.last.channel.send.mock.calls[0][0])).toMatchObject({
    type: "computer.command.results",
    results: [{ command_id: "b" }],
  });
  await call.close();
});

test("standard WebRTC uses the native GA data channel and a separate control lease", async () => {
  const pending = connectRealtime({
    ...opts,
    session: { type: "realtime", model: "gpt-realtime-2.1" },
    tracks: {},
  });
  await socketReady();
  expect(Peer.last.createDataChannel).toHaveBeenCalledWith("oai-events");
  Socket.last.open();
  Peer.last.channel.onmessage!({
    data: JSON.stringify({ type: "session.created", session: { id: "native" } }),
  });
  const call = await pending;
  call.send({ type: "response.create" });
  expect(Peer.last.channel.send).toHaveBeenCalledWith('{"type":"response.create"}');
  expect(Socket.last.send).not.toHaveBeenCalled();
  Socket.last.onclose!();
  await call.closed;
  expect(Peer.last.close).toHaveBeenCalled();
});

test("Skydive GA mode closes the lease when the user stops sharing", async () => {
  const pending = connectRealtime({ ...opts, skydiveFormat: "openai" });
  await socketReady();
  Socket.last.open();
  Peer.last.channel.onmessage!({ data: JSON.stringify({ type: "session.created" }) });
  const call = await pending;
  call.send({
    type: "conversation.item.create",
    item: { type: "message", role: "user", content: [{ type: "input_text", text: "hello" }] },
  });
  expect(JSON.parse(Peer.last.channel.send.mock.calls[0][0])).toMatchObject({
    type: "input.text.append",
    text: "hello",
  });
  video.dispatchEvent(new Event("ended"));
  await call.closed;
  expect(Peer.last.close).toHaveBeenCalledTimes(1);
  expect(Socket.last.close).toHaveBeenCalledTimes(1);
});
test("a throwing application handler closes transports without fabricating a protocol error", async () => {
  const onEvent = jest.fn(() => {
    throw new Error("app error");
  });
  const pending = connectRealtime({ ...opts, onEvent });
  await socketReady();
  Socket.last.open();
  expect(() =>
    Peer.last.channel.onmessage!({ data: JSON.stringify({ type: "session.created" }) })
  ).toThrow("app error");
  await expect(pending).rejects.toThrow();
  expect(onEvent).toHaveBeenCalledTimes(1);
  expect(Peer.last.close).toHaveBeenCalled();
});
test.each(["track", "local"])("cleans up a throwing %s callback", async kind => {
  const pending = connectRealtime({
    ...opts,
    onEvent: e => {
      if (e.type === "translator.error") throw new Error("local");
    },
    onTrack: () => {
      throw new Error("track");
    },
  });
  await socketReady();
  Socket.last.open();
  Peer.last.channel.onmessage!({ data: JSON.stringify({ type: "session.created" }) });
  const call = await pending;
  if (kind === "track") expect(() => (Peer.last.ontrack as () => void)()).toThrow("track");
  else expect(() => call.send({ type: "invalid" })).toThrow("local");
  await call.closed;
  expect(Socket.last.close).toHaveBeenCalledTimes(1);
  expect(Peer.last.close).toHaveBeenCalledTimes(1);
});
