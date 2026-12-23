/**
 * #16186: o contato do próprio editor no apoia.se não precisa ser assinante e
 * não conta no aviso "apoiador pago sem assinante ativo"; os demais seguem.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  excludeEditorContacts,
  parseApoioGateEditorContactIds,
  readEditorContactIdentity,
} from "../scripts/lib/apoio-gate-editor-emails.ts";
import { diffApoioTags } from "../scripts/lib/apoio-nivel-sync.ts";
import { summarizeNotSubscribed } from "../scripts/lib/apoios-diff-alarm.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const contact = (contactId: string, email: string) => ({
  contactId,
  contactName: contactId,
  emails: [email],
  level: "mantenedor" as const,
  unresolved: false,
});

const unmatched = diffApoioTags(
  [
    contact("editor-por-id", "outro@example.com"),
    contact("editor-por-email", "Editor@Example.com"),
    contact("apoiador", "apoiador@example.com"),
  ],
  [],
).notSubscribed;

describe("contatos do editor no aviso de apoiador sem assinante (#16186)", () => {
  it("ignora o editor por id e por e-mail; o outro apoiador segue alarmando", () => {
    const r = excludeEditorContacts(unmatched, { emails: ["editor@example.com"], contactIds: ["editor-por-id"] });
    assert.equal(r.ignored, 2);
    assert.deepEqual(summarizeNotSubscribed(r.kept).map((e) => e.contactId), ["apoiador"]);
  });

  it("lista vazia não ignora ninguém", () => {
    const r = excludeEditorContacts(unmatched, { emails: [], contactIds: [] });
    assert.equal(r.ignored, 0);
    assert.equal(summarizeNotSubscribed(r.kept).length, 3);
  });

  it("contact_ids ausente ou fora do formato vira lista vazia", () => {
    for (const cfg of [null, {}, { apoio_gate_editor_emails: null }, { apoio_gate_editor_emails: { contact_ids: "x" } }]) {
      assert.deepEqual(parseApoioGateEditorContactIds(cfg), []);
    }
    assert.deepEqual(
      parseApoioGateEditorContactIds({ apoio_gate_editor_emails: { contact_ids: [" a ", "a", 1, ""] } }),
      ["a"],
    );
  });

  it("o config real traz o contato do editor", () => {
    assert.ok(readEditorContactIdentity(ROOT).contactIds.some((id) => id.startsWith("6d2a8e3f")));
  });

  it("o alarme e o sync aplicam a mesma função", () => {
    for (const script of ["apoios-diff-alarm.ts", "sync-apoio-nivel-kit.ts"]) {
      const src = readFileSync(resolve(ROOT, "scripts", script), "utf8");
      assert.match(src, /excludeEditorContacts\(diff\.notSubscribed, readEditorContactIdentity\(ROOT\)\)/, script);
    }
  });
});
