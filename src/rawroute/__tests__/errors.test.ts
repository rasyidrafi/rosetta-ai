import { makeClientError, probeFailureMessage, upstreamErrorDetails } from "../errors";

test("policy probes extract safe provider details from JSON or plain text", () => {
  expect(probeFailureMessage('{"detail":"Unsupported service tier"}')).toBe(
    "Unsupported service tier"
  );
  expect(probeFailureMessage("Temporarily busy")).toBe("Temporarily busy");
  expect(probeFailureMessage("invalid key sk-abc123")).toBe("The provider returned an error.");
  expect(probeFailureMessage("")).toBeUndefined();
});

test("extracts nested response errors and Codex detail", () => {
  expect(
    upstreamErrorDetails({
      type: "response.failed",
      response: { error: { message: "synthetic failure", code: "bad_value" } },
    })
  ).toEqual({ message: "synthetic failure", type: "bad_value", code: "bad_value" });
  expect(upstreamErrorDetails({ detail: "synthetic failure" }).message).toBe("synthetic failure");
  expect(
    makeClientError("anthropic-messages", upstreamErrorDetails({ error: { message: "bad" } }))
  ).toMatchObject({ type: "error", error: { type: "api_error", message: "bad" } });
});

test("does not expose credentials or opaque documents and bounds messages", () => {
  for (const message of [
    "Bearer secret123",
    "api key: abc",
    '{"private":"value"}',
    "https://example.com/?token=x",
  ])
    expect(upstreamErrorDetails({ error: { message } }).message).toBe(
      "The provider returned an error."
    );
  expect(upstreamErrorDetails({ message: "a".repeat(1000) }).message).toHaveLength(512);
});

test("does not echo credential-shaped identifiers", () => {
  const details = upstreamErrorDetails({
    error: { code: "sk-abc123", type: "sk-abc123", message: "failed" },
  });
  expect(details).toEqual({ code: undefined, type: undefined, message: "failed" });
  expect(JSON.stringify(makeClientError("openai-responses", details))).not.toContain("sk-");
});

test("a prefix cannot hide a credential in a provider error", () => {
  expect(
    upstreamErrorDetails({ error: { code: "invalid_sk-abc123", message: "invalid_sk-abc123" } })
  ).toEqual({ message: "The provider returned an error.", type: undefined, code: undefined });
});
