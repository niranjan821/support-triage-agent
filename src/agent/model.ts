// The model behind one small interface. The agent loop never sees a provider's
// message format: it stores the conversation as plain JSON and asks the model
// client to build each message. Switching from Gemini to Claude or OpenAI means
// writing another ModelClient, not touching the loop.
import type { Content, FunctionDeclaration } from "@google/genai";
import { generate, textOf } from "../llm.js";

export interface ToolSpec {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
  /** Extra facts from the tool's listing, e.g. whether it dedupes by idempotency key (src/mcp/meta.ts). */
  _meta?: Record<string, unknown>;
}

export interface ModelCall {
  id?: string;
  name: string;
  args: Record<string, unknown>;
}

export interface ModelTurn {
  /** The model's whole turn, to append to the conversation as is (Gemini needs its thought signatures back). Null if it returned nothing. */
  content: unknown | null;
  text: string;
  calls: ModelCall[];
  usage: { inputTokens: number; outputTokens: number; totalTokens: number };
  /** Which model answered (after any fallback). */
  model: string;
}

export interface ToolResult {
  id?: string;
  name: string;
  result: string;
}

export interface ModelClient {
  generate(req: { system: string; contents: unknown[]; tools: ToolSpec[]; signal?: AbortSignal }): Promise<ModelTurn>;
  /** The conversation's first message. */
  userMessage(text: string): unknown;
  /** One message carrying the results of every tool call in a turn. */
  toolResultsMessage(results: ToolResult[]): unknown;
}

function toDeclaration(t: ToolSpec): FunctionDeclaration {
  const { $schema, ...schema } = t.inputSchema;
  return { name: t.name, description: t.description, parametersJsonSchema: schema };
}

export function geminiModel(): ModelClient {
  return {
    async generate({ system, contents, tools, signal }) {
      const { res, model } = await generate({
        contents: contents as Content[],
        config: {
          systemInstruction: system,
          tools: [{ functionDeclarations: tools.map(toDeclaration) }],
          temperature: 0,
          abortSignal: signal,
        },
      });
      const usage = res.usageMetadata;
      return {
        content: res.candidates?.[0]?.content ?? null,
        text: textOf(res),
        calls: (res.functionCalls ?? []).map((c) => ({ id: c.id, name: c.name ?? "", args: (c.args ?? {}) as Record<string, unknown> })),
        usage: {
          inputTokens: usage?.promptTokenCount ?? 0,
          outputTokens: usage?.candidatesTokenCount ?? 0,
          totalTokens: usage?.totalTokenCount ?? 0,
        },
        model,
      };
    },
    userMessage: (text) => ({ role: "user", parts: [{ text }] }),
    toolResultsMessage: (results) => ({
      role: "user",
      parts: results.map((r) => ({ functionResponse: { id: r.id, name: r.name, response: { result: r.result } } })),
    }),
  };
}
