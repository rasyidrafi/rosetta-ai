import { createRealtimeCalling, type CallingOptions } from "../calling";
import { connectRealtime } from "../browser";

jest.mock("../browser", () => ({ connectRealtime: jest.fn() }));
const connect = connectRealtime as jest.MockedFunction<typeof connectRealtime>;
const session = (model: string) => ({ type: "realtime" as const, model });
const tracks = {};
function fakeConnection() {
  let finish!: () => void;
  const closed = new Promise<void>(resolve => { finish = resolve; });
  return { send: jest.fn(), close: jest.fn(async () => { finish(); }), closed, setMuted: jest.fn(), replaceAudioTrack: jest.fn(), replaceVideoTrack: jest.fn() };
}
beforeEach(() => connect.mockReset());

test("switch closes the previous call and resumes finalized transcript in valid Live history and Skydive prompt", async () => {
  const first = fakeConnection(), second = fakeConnection(), third = fakeConnection();
  const order: string[] = [];
  first.close.mockImplementation(async () => { order.push("close"); });
  connect.mockImplementation(async () => { order.push("connect"); return [first, second, third][connect.mock.calls.length - 1] as never; });
  const issueSecret = jest.fn<ReturnType<CallingOptions["issueSecret"]>, Parameters<CallingOptions["issueSecret"]>>(async () => "secret");
  const call = createRealtimeCalling({ baseURL: "https://example.test/v1", issueSecret });
  await call.switch({ session: session("gpt-realtime"), tracks });
  connect.mock.calls[0][0].onEvent({ type: "conversation.item.input_audio_transcription.completed", item_id: "one", transcript: "hello" });
  await call.switch({ session: session("gpt-live-1.1-codex"), tracks });
  expect(order).toEqual(["connect", "close", "connect"]);
  expect(issueSecret.mock.calls[1][0]).toMatchObject({ initial_items: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hello" }] }] });
  expect(connect.mock.calls[1][0].session).toEqual(issueSecret.mock.calls[1][0]);
  await call.switch({ session: session("skydive"), tracks });
  expect(connect.mock.calls[2][0].session.prompt).toContain("user: hello");
  await call.close();
});

test("close cancels a pending secret issuer and prevents a late connection", async () => {
  let resolve!: (secret: string) => void;
  let signal!: AbortSignal;
  const call = createRealtimeCalling({ baseURL: "https://example.test/v1", issueSecret: (_session, s) => { signal = s; return new Promise(r => { resolve = r; }); } });
  const start = call.switch({ session: session("gpt-realtime"), tracks });
  await Promise.resolve(); await Promise.resolve();
  const closing = call.close();
  await expect(start).rejects.toMatchObject({ name: "AbortError" });
  await closing;
  expect(signal.aborted).toBe(true);
  resolve("late");
  await Promise.resolve();
  expect(connect).not.toHaveBeenCalled();
});

test("text and media controls use the active connection", async () => {
  const connection = fakeConnection();
  connect.mockResolvedValue(connection as never);
  const call = createRealtimeCalling({ baseURL: "https://example.test/v1", issueSecret: async () => "secret" });
  await call.switch({ session: session("gpt-realtime"), tracks });
  call.text("hello");
  expect(connection.send.mock.calls.map(([event]) => event.type)).toEqual(["conversation.item.create", "response.create"]);
  call.setMuted(true);
  call.replaceAudioTrack(null);
  expect(connection.setMuted).toHaveBeenCalledWith(true);
  expect(connection.replaceAudioTrack).toHaveBeenCalledWith(null);
  await call.close();
});

test("close during connection startup closes a late connection", async () => {
  const connection = fakeConnection();
  let resolve!: (value: Awaited<ReturnType<typeof connectRealtime>>) => void;
  connect.mockImplementation(() => new Promise(r => { resolve = r; }));
  const call = createRealtimeCalling({ baseURL: "https://example.test/v1", issueSecret: async () => "secret" });
  const start = call.switch({ session: session("gpt-realtime"), tracks });
  while (!resolve) await Promise.resolve();
  const closing = call.close();
  resolve(connection as never);
  await expect(start).rejects.toMatchObject({ name: "AbortError" });
  await closing;
  expect(connection.close).toHaveBeenCalled();
});
