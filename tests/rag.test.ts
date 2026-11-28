import { describe, expect, it } from "vitest";
import { chunkArticles, cosine, topK, type IndexedChunk } from "../src/rag/store.js";

describe("chunking", () => {
  it("splits every article into sections that keep their source ID", () => {
    const chunks = chunkArticles();
    expect(chunks.length).toBeGreaterThan(12);
    expect(chunks.every((c) => /^KB-\d{3}#\d+$/.test(c.id))).toBe(true);
    expect(chunks.find((c) => c.section.includes("QB-401"))?.articleId).toBe("KB-003");
  });
});

describe("vector search", () => {
  it("ranks the closest vector first", () => {
    const mk = (id: string, vector: number[]): IndexedChunk => ({ id, articleId: id, title: "", section: "", text: "", vector });
    const hits = topK([1, 0], [mk("far", [0, 1]), mk("near", [0.9, 0.1]), mk("mid", [0.5, 0.5])], 2);
    expect(hits.map((h) => h.chunk.id)).toEqual(["near", "mid"]);
    expect(cosine([1, 0], [1, 0])).toBeCloseTo(1);
  });
});
