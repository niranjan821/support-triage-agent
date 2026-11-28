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
