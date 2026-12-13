import type OpenAI from "openai";

type Chunk = OpenAI.ChatCompletionChunk;
type Delta = Chunk["choices"][number]["delta"];
type ToolDelta = NonNullable<Delta["tool_calls"]>[number] & {
  custom?: { name?: string; input?: string };
};

type PendingTool = {
  id: string;
  name: string;
  type?: string;
  custom: boolean;
  fragments: string[];
};

// Providers can send the same identity again, a cumulative prefix, or its remaining suffix.
function mergeIdentity(current: string, part?: string, names?: readonly string[]) {
  if (!part || !current) return part || current;
  const joined = current + part;
  if (!part.startsWith(current)) return joined;
  // An overlapping suffix can look cumulative ("s" + "sh_exec").
  if (names && !names.includes(part) && names.some(name => name.startsWith(joined))) return joined;
  return part;
}

/** Keep the first tool streaming and serialize later tools before following content. */
export class ChatToolOrder {
  private readonly names: string[];
  private firstIndex?: number;
  private firstStarted = false;
  private pending = new Map<number, PendingTool>();
  // Reserve each later tool's position when it first appears. Its remaining
  // argument fragments may arrive after subsequent text or other tools.
  private following: (Chunk | number)[] = [];

  constructor(tools: OpenAI.ChatCompletionTool[] = []) {
    this.names = tools.map(tool =>
      tool.type === "function" ? tool.function.name : tool.custom.name
    );
  }

  // A start event cannot be renamed. Hold a prefix of a declared tool until
  // the remaining name arrives, without delaying a complete first call.
  private awaitingName(tool: PendingTool) {
    if (tool.fragments.length && this.names.includes(tool.name)) return false;
    return this.names.some(name => name !== tool.name && name.startsWith(tool.name));
  }

  private toolChunk(chunk: Chunk, call: ToolDelta): Chunk {
    return {
      ...chunk,
      usage: undefined,
      choices: [{ ...chunk.choices[0], finish_reason: null, delta: { tool_calls: [call] } }],
    };
  }

  private assembled(index: number, tool: PendingTool): ToolDelta {
    if (tool.custom) {
      return {
        index,
        id: tool.id,
        type: "custom",
        custom: { name: tool.name, input: tool.fragments.join("") },
      } as ToolDelta;
    }
    return {
      index,
      id: tool.id,
      type: tool.type,
      function: { name: tool.name, arguments: tool.fragments.join("") },
    } as ToolDelta;
  }

  push(chunk: Chunk): Chunk[] {
    const choice = chunk.choices?.[0];
    if (!choice) return [chunk];
    const result: Chunk[] = [];
    const calls = choice.delta?.tool_calls as ToolDelta[] | undefined;
    if (this.firstIndex === undefined && !calls?.length) return [chunk];
    // The converter processes reasoning before tools and text after tools.
    const { reasoning, reasoning_content, ...remaining } =
      (choice.delta as Delta & {
        reasoning?: string;
        reasoning_content?: string;
      }) || {};
    const addContent = (delta: Delta) => {
      const next = {
        ...chunk,
        usage: undefined,
        choices: [{ ...choice, finish_reason: null, delta }],
      };
      if (this.firstIndex === undefined) result.push(next);
      else this.following.push(next);
    };
    if (reasoning || reasoning_content) addContent({ reasoning, reasoning_content } as Delta);
    if (calls?.length) {
      for (const call of calls) {
        if (this.firstIndex === undefined) this.firstIndex = call.index;
        const fragment = call.custom?.input ?? call.function?.arguments;
        if (call.index === this.firstIndex && this.firstStarted) {
          // Some providers repeat the ID and name alongside each arguments delta.
          // Only the input belongs to a tool that has already started.
          if (fragment) {
            const delta = call.custom
              ? { custom: { input: fragment } }
              : { function: { arguments: fragment } };
            result.push(this.toolChunk(chunk, { index: call.index, ...delta }));
          }
          continue;
        }
        let tool = this.pending.get(call.index);
        if (!tool) {
          tool = { id: "", name: "", custom: false, fragments: [] };
          this.pending.set(call.index, tool);
          this.following.push(call.index);
        }
        tool.id = mergeIdentity(tool.id, call.id);
        if (call.type) tool.type = call.type;
        if (call.type === "custom" || call.custom) tool.custom = true;
        tool.name = mergeIdentity(tool.name, call.custom?.name ?? call.function?.name, this.names);
        if (fragment) tool.fragments.push(fragment);
        if (call.index === this.firstIndex && tool.id && tool.name && !this.awaitingName(tool)) {
          result.push(this.toolChunk(chunk, this.assembled(call.index, tool)));
          this.pending.delete(call.index);
          this.firstStarted = true;
        }
      }
    }

    delete remaining.tool_calls;
    if (Object.keys(remaining).length) addContent(remaining);

    if (choice.finish_reason) {
      for (const entry of this.following) {
        if (typeof entry !== "number") {
          result.push(entry);
          continue;
        }
        const tool = this.pending.get(entry);
        if (tool?.id && tool.name) result.push(this.toolChunk(chunk, this.assembled(entry, tool)));
      }
      this.pending.clear();
      this.following = [];
    }
    // Preserve the original usage and finish marker, even when there is no content.
    if (choice.finish_reason || chunk.usage) {
      result.push({ ...chunk, choices: [{ ...choice, delta: {} }] });
    }
    return result;
  }
}
