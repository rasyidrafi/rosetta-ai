import type { Frame } from "./live";

/** Generate one correlated Realtime response for a client-managed function call. */
export function functionCallEvents(
  name: string,
  callId: string,
  input: Frame,
  id: (prefix: string) => string,
  event: (type: string, fields: Frame) => Frame
): Frame[] {
  const responseId = id("resp"),
    itemId = id("item");
  const args = JSON.stringify(input);
  const item = {
    id: itemId,
    type: "function_call",
    name,
    call_id: callId,
    arguments: args,
    status: "completed",
  };
  return [
    event("response.created", {
      response: {
        object: "realtime.response",
        id: responseId,
        status: "in_progress",
        output: [],
      },
    }),
    event("response.output_item.added", {
      response_id: responseId,
      output_index: 0,
      item: { ...item, arguments: "", status: "in_progress" },
    }),
    event("response.function_call_arguments.delta", {
      response_id: responseId,
      item_id: itemId,
      output_index: 0,
      call_id: callId,
      delta: args,
    }),
    event("response.function_call_arguments.done", {
      response_id: responseId,
      item_id: itemId,
      output_index: 0,
      call_id: callId,
      name,
      arguments: args,
    }),
    event("response.output_item.done", { response_id: responseId, output_index: 0, item }),
    event("response.done", {
      response: {
        object: "realtime.response",
        id: responseId,
        status: "completed",
        output: [item],
      },
    }),
  ];
}
