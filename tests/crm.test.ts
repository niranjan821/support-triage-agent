import { beforeEach, describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import * as crm from "../src/crm/repo.js";
import { seed } from "../src/crm/seed.js";

let db: DatabaseSync;
beforeEach(() => {
  db = new DatabaseSync(":memory:");
  seed(db);
});

describe("CRM tools", () => {
  it("reads a case with its contact", () => {
    const c = crm.getCase(db, "CASE-1004") as any;
    expect(c.subject).toBe("QuickBooks not syncing");
    expect(c.contact_email).toContain("@orchardlane.example");
  });
  it("escalating records the team and changes status", () => {
    crm.escalateCase(db, "CASE-1003", "privacy", "GDPR deletion request");
    const c = crm.getCase(db, "CASE-1003") as any;
    expect(c.status).toBe("escalated");
    expect(c.notes[0].kind).toBe("escalated_to_privacy");
  });
  it("rejects writes to cases that don't exist", () => {
    expect(() => crm.sendReply(db, "CASE-9999", "hi")).toThrow(/not found/);
  });
});

const replies = (caseId: string) => (crm.getCase(db, caseId) as any).notes.filter((n: any) => n.kind === "reply_to_customer");

describe("idempotency keys", () => {
  it("the same key twice writes once, and the repeat returns the first result", () => {
    const send = () => crm.sendReply(db, "CASE-1004", "Try reconnecting.");
    const first = crm.idempotent(db, "run_a:2:1", "send_reply", { case_id: "CASE-1004", message: "Try reconnecting." }, send);
    const again = crm.idempotent(db, "run_a:2:1", "send_reply", { message: "Try reconnecting.", case_id: "CASE-1004" }, send); // key order doesn't matter
    expect(first).toEqual({ result: { sent: true, case_id: "CASE-1004" }, replayed: false });
    expect(again).toEqual({ result: { sent: true, case_id: "CASE-1004" }, replayed: true });
    expect(replies("CASE-1004")).toHaveLength(1);
  });

  it("the same key for a different call is refused, and nothing is written", () => {
    crm.idempotent(db, "run_a:2:1", "send_reply", { case_id: "CASE-1004", message: "A" }, () => crm.sendReply(db, "CASE-1004", "A"));
    expect(() =>
      crm.idempotent(db, "run_a:2:1", "send_reply", { case_id: "CASE-1004", message: "B" }, () => crm.sendReply(db, "CASE-1004", "B")),
    ).toThrow(crm.IdempotencyConflictError);
    expect(replies("CASE-1004").map((n: any) => n.body)).toEqual(["A"]);
  });

  it("a write that fails saves no key, so a retry really tries again", () => {
    const args = { case_id: "CASE-9999", message: "hi" };
    expect(() => crm.idempotent(db, "k", "send_reply", args, () => crm.sendReply(db, "CASE-9999", "hi"))).toThrow(/not found/);
    expect(db.prepare("select count(*) as n from idempotency_keys").get()).toEqual({ n: 0 });
  });

  it("the write and the key commit together: a crash mid-write leaves neither", () => {
    expect(() =>
      crm.idempotent(db, "k", "send_reply", {}, () => {
        crm.sendReply(db, "CASE-1004", "half-done");
        throw new Error("simulated crash");
      }),
    ).toThrow("simulated crash");
    expect(replies("CASE-1004")).toHaveLength(0); // rolled back with the key
  });
});

describe("over MCP", () => {
  it("write tools advertise idempotency, and the key passes through _meta from the agent's client", async () => {
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
    const { createServer } = await import("../src/mcp/server.js");
    const { mcpTools, supportsIdempotency } = await import("../src/agent/tools.js");

    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await createServer(db).connect(serverSide);
    const client = new Client({ name: "test", version: "1" });
    await client.connect(clientSide);
    const { tools: listed } = await client.listTools();
    const tools = mcpTools({ client, tools: listed, close: () => client.close() });

    expect(tools.tools.filter(supportsIdempotency).map((t) => t.name).sort()).toEqual(["escalate_case", "send_reply", "update_case"]);
    const args = { case_id: "CASE-1004", message: "Try reconnecting." };
    const first = await tools.call("send_reply", args, { idempotencyKey: "run_a:2:1" });
    const again = await tools.call("send_reply", args, { idempotencyKey: "run_a:2:1" });
    expect(JSON.parse(first.text)).toEqual({ sent: true, case_id: "CASE-1004" });
    expect(JSON.parse(again.text)).toEqual({ sent: true, case_id: "CASE-1004", replayed: true });
    expect(replies("CASE-1004")).toHaveLength(1);

    const clash = await tools.call("send_reply", { ...args, message: "Different" }, { idempotencyKey: "run_a:2:1" });
    expect(clash.isError).toBe(true);
    await client.close();
  }, 30_000); // first import of the server pulls in the MCP and Gemini SDKs
});

describe("idempotency key cleanup", () => {
  it("deletes keys older than the retention period and keeps recent ones", () => {
    const insert = db.prepare("insert into idempotency_keys (key, tool, args_hash, result, created_at) values (?, 'send_reply', 'h', '{}', ?)");
    const now = Date.parse("2026-12-12T00:00:00Z");
    insert.run("old", new Date(now - 9 * 86400_000).toISOString());
    insert.run("recent", new Date(now - 2 * 86400_000).toISOString());
    expect(crm.pruneIdempotencyKeys(db, crm.IDEMPOTENCY_KEY_DAYS, now)).toBe(1);
    expect(db.prepare("select key from idempotency_keys").all().map((r: any) => r.key)).toEqual(["recent"]);
  });
});
