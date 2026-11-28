// One place for model config and retries. The free tier returns 429 when
// you go over the per-minute quota, and 503 when the model is busy, so every
// call goes through withRetry().
import "./env.js";
import { GoogleGenAI } from "@google/genai";

export const MODEL = process.env.GEMINI_MODEL ?? "gemini-3.5-flash-lite";
export const EMBEDDING_MODEL = process.env.EMBEDDING_MODEL ?? "gemini-embedding-001";

let client: GoogleGenAI | null = null;
export function gemini() {
  if (!process.env.GEMINI_API_KEY) {
    throw new Error("GEMINI_API_KEY is not set. Copy .env.example to .env and add a key from https://aistudio.google.com/apikey");
  }
  client ??= new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
  return client;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function withRetry<T>(fn: () => Promise<T>, label = "gemini", maxAttempts = 6): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (err: any) {
      const status = err?.status ?? err?.code;
      if (!isOverloaded(err) || attempt >= maxAttempts) throw err;
      // Honour the server's suggested delay when it gives one ("retryDelay":"23s").
      const hinted = /retryDelay"?:\s*"(\d+)s/.exec(String(err?.message))?.[1];
      const waitMs = hinted ? Number(hinted) * 1000 + 500 : Math.min(60_000, 2 ** attempt * 1000);
      process.stderr.write(`[${label}] ${status}, retrying in ${Math.round(waitMs / 1000)}s (attempt ${attempt}/${maxAttempts})\n`);
      await sleep(waitMs);
    }
  }
}

// If the main model is overloaded, fall back to the next one instead of failing.
export const MODEL_CHAIN = [
  MODEL,
  ...(process.env.GEMINI_FALLBACK_MODELS ?? "gemini-3.1-flash-lite,gemini-3.8-flash").split(",").map((m) => m.trim()),
].filter((m, i, all) => m && all.indexOf(m) === i);

// 429 quota, 5xx overloaded, or our own timeout: all worth retrying / falling back.
const isOverloaded = (err: any) =>
  [429, 500, 503, 504].includes(err?.status ?? err?.code) || /timed? ?out|abort/i.test(String(err?.name) + String(err?.message));

const CALL_TIMEOUT_MS = Number(process.env.MODEL_TIMEOUT_MS ?? 30_000);

type GenerateParams = Omit<Parameters<GoogleGenAI["models"]["generateContent"]>[0], "model">;

/** generateContent with retries, then fallback down MODEL_CHAIN. Returns which model answered. */
export async function generate(params: GenerateParams, label = "gemini") {
  let lastErr: unknown;
  for (const [i, model] of MODEL_CHAIN.entries()) {
    try {
      // Fewer retries on the main model so we fall back quickly; more on the last resort.
      const attempts = i === MODEL_CHAIN.length - 1 ? 5 : 2;
      const res = await withRetry(
        () => gemini().models.generateContent({ ...params, model, config: { ...params.config, httpOptions: { timeout: CALL_TIMEOUT_MS } } }),
        `${label}:${model}`,
        attempts,
      );
      return { res, model };
    } catch (err) {
      lastErr = err;
      if (!isOverloaded(err)) throw err;
      if (i < MODEL_CHAIN.length - 1) process.stderr.write(`[${label}] ${model} unavailable, falling back to ${MODEL_CHAIN[i + 1]}\n`);
    }
  }
  throw lastErr;
}

/** Text parts only (reading .text on a tool-call response logs an SDK warning). */
export function textOf(res: { candidates?: { content?: { parts?: { text?: string; thought?: boolean }[] } }[] }) {
  return (res.candidates?.[0]?.content?.parts ?? [])
    .filter((p) => p.text && !p.thought)
    .map((p) => p.text)
    .join("");
}

export async function embed(texts: string[], taskType: "RETRIEVAL_DOCUMENT" | "RETRIEVAL_QUERY") {
  const res = await withRetry(
    () =>
      gemini().models.embedContent({
        model: EMBEDDING_MODEL,
        contents: texts,
        config: { taskType, outputDimensionality: 768 },
      }),
    "embed",
  );
  return (res.embeddings ?? []).map((e) => e.values ?? []);
}
