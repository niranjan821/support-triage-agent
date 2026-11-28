// A small vector store: help-center articles are split by section, embedded
// once (npm run index) and saved to JSON. Search is cosine similarity in memory.
// For 12 articles that is plenty; in production this would be pgvector,
// Azure AI Search or Salesforce Data Cloud's vector search.
import fs from "node:fs";
import path from "node:path";
import { embed, EMBEDDING_MODEL } from "../llm.js";

export const KB_DIR = path.resolve("data/kb");
export const INDEX_PATH = path.resolve("data/kb-index.json");

export interface Chunk {
  id: string; // e.g. KB-003#2
  articleId: string; // KB-003
  title: string;
  section: string;
  text: string;
}
export interface IndexedChunk extends Chunk {
  vector: number[];
}

/** Split each markdown article into one chunk per "## " section. */
export function chunkArticles(dir = KB_DIR): Chunk[] {
  const chunks: Chunk[] = [];
  for (const file of fs.readdirSync(dir).filter((f) => f.endsWith(".md")).sort()) {
    const md = fs.readFileSync(path.join(dir, file), "utf8");
    const heading = /^# (KB-\d+) (.+)$/m.exec(md);
    if (!heading) continue;
    const [, articleId, title] = heading;
    md.split(/^## /m)
      .slice(1)
      .forEach((block, i) => {
        const [section, ...body] = block.split("\n");
        chunks.push({ id: `${articleId}#${i + 1}`, articleId, title, section: section.trim(), text: body.join("\n").trim() });
      });
  }
  return chunks;
}

export function cosine(a: number[], b: number[]) {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return dot / (Math.sqrt(na) * Math.sqrt(nb) || 1);
}

export function topK(queryVec: number[], chunks: IndexedChunk[], k: number) {
  return chunks
    .map((c) => ({ chunk: c, score: cosine(queryVec, c.vector) }))
    .sort((x, y) => y.score - x.score)
    .slice(0, k);
}

let cache: IndexedChunk[] | null = null;
function loadIndex(): IndexedChunk[] {
  if (cache) return cache;
  if (!fs.existsSync(INDEX_PATH)) throw new Error("Knowledge-base index missing. Run: npm run index");
  const data = JSON.parse(fs.readFileSync(INDEX_PATH, "utf8"));
  if (data.model !== EMBEDDING_MODEL) throw new Error(`Index was built with ${data.model}; rebuild with npm run index`);
  return (cache = data.chunks);
}

// Below this similarity a result is reported as weak, so the agent can say
// "the help center doesn't cover this" instead of stretching a loose match.
export const WEAK_MATCH = 0.6;

export async function searchKb(query: string, k = 4) {
  const [qv] = await embed([query], "RETRIEVAL_QUERY");
  const hits = topK(qv, loadIndex(), k);
  return {
    query,
    best_score: Number(hits[0]?.score.toFixed(3) ?? 0),
    weak_match: (hits[0]?.score ?? 0) < WEAK_MATCH,
    results: hits.map(({ chunk, score }) => ({
      source: chunk.articleId,
      title: `${chunk.title} > ${chunk.section}`,
      score: Number(score.toFixed(3)),
      text: chunk.text,
    })),
  };
}

export async function buildIndex() {
  const chunks = chunkArticles();
  const vectors = await embed(
    chunks.map((c) => `${c.title} — ${c.section}\n${c.text}`),
    "RETRIEVAL_DOCUMENT",
  );
  const indexed = chunks.map((c, i) => ({ ...c, vector: vectors[i] }));
  fs.writeFileSync(INDEX_PATH, JSON.stringify({ model: EMBEDDING_MODEL, builtAt: new Date().toISOString(), chunks: indexed }));
  cache = indexed;
  return indexed.length;
}
