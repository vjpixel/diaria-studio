/**
 * #16367: o que sobrou depois do guard do studio-server. serve-preview confere
 * o `Host`, a prévia do HTML da edição vai para iframe em sandbox e o
 * smoke-test do tunnel está agendado.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startPreviewServer } from "../scripts/serve-preview.ts";
import { isLoopbackHostHeader } from "../scripts/lib/shared/loopback-host.ts";
// @ts-expect-error -- módulo de browser sem .d.ts
import { previewSandboxFor } from "../scripts/studio-ui/public/revisao-guards.js";
import { getScheduledTaskByName } from "../scripts/lib/scheduled-tasks.ts";

function get(port: number, host: string, path = "/preview.html"): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, headers: { host } }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => (body += chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

describe("serve-preview confere o Host (#16367)", () => {
  it("Host estranho dá 403 sem o conteúdo; loopback segue 200", async () => {
    const dir = mkdtempSync(join(tmpdir(), "preview-host-16367-"));
    writeFileSync(join(dir, "preview.html"), "<p>conteudo-da-edicao</p>");
    const server = await startPreviewServer({ filePath: join(dir, "preview.html"), watch: true });
    try {
      for (const path of ["/preview.html", "/__live-reload"]) {
        const res = await get(server.port, `atacante.example:${server.port}`, path);
        assert.equal(res.status, 403, path);
        assert.ok(!res.body.includes("conteudo-da-edicao"));
      }
      for (const host of [`127.0.0.1:${server.port}`, "localhost:8080"]) {
        const res = await get(server.port, host);
        assert.equal(res.status, 200, host);
        assert.ok(res.body.includes("conteudo-da-edicao"));
      }
    } finally {
      await server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("isLoopbackHostHeader", () => {
    for (const ok of ["127.0.0.1", "localhost:1", "[::1]:4174"]) assert.equal(isLoopbackHostHeader(ok), true, ok);
    for (const bad of [undefined, "", "studio.diar.ia.br", "127.0.0.1.nip.io", "localhost@evil.example"]) {
      assert.equal(isLoopbackHostHeader(bad), false, String(bad));
    }
  });
});

describe("sandbox da prévia da revisão (#16367)", () => {
  it("HTML da edição como está: sandbox sem scripts e sem mesma origem", () => {
    for (const slug of ["html-final", "html-final-patronos"]) {
      const sandbox = previewSandboxFor(slug);
      assert.ok(sandbox !== null, slug);
      assert.ok(!sandbox.includes("allow-scripts") && !sandbox.includes("allow-same-origin"), sandbox);
    }
  });

  it("previews renderizados ficam sem o atributo (edição inline)", () => {
    for (const slug of ["reviewed", "social", "categorized"]) assert.equal(previewSandboxFor(slug), null, slug);
  });
});

describe("smoke-test do tunnel agendado (#16367)", () => {
  it("roda contra o host público, sem exit de falha aceito como sucesso", () => {
    const task = getScheduledTaskByName("Diaria-Studio-Tunnel-Access-Check");
    assert.ok(task, "task ausente do registro");
    assert.equal(task.enabled ?? true, true);
    assert.equal(task.steps[0].script, "scripts/studio/verify-remote-tunnel.ts");
    assert.deepEqual(task.steps[0].args, ["--url", "https://studio.diar.ia.br"]);
    assert.equal(task.successExitCodes, undefined);
    assert.ok(!task.steps[0].bestEffort);
  });
});
