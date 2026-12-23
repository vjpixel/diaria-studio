/**
 * #16482: a barreira comum das issues de alarme (`maskingGhRun`) também tira
 * endereço IP, sem mascarar versão nem data. IPs só das faixas de documentação.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { replaceIps } from "../scripts/lib/shared/ip-mask.ts";
import { maskPersonalForPublic, publicAlarmFingerprint } from "../scripts/lib/shared/email-mask.ts";
import { alarmFindingMarker, maskingGhRun } from "../scripts/lib/alarm-issues.ts";

const mask = (s: string) => replaceIps(s, () => "[ip]");

describe("replaceIps (#16482)", () => {
  it("mascara IPv4 e IPv6, inclusive colados à pontuação", () => {
    assert.equal(mask("de 203.0.113.9."), "de [ip].");
    assert.equal(mask("host 198.51.100.7:443 ip_192.0.2.1"), "host [ip]:443 ip_[ip]");
    assert.equal(mask("address 2001:db8:aaaa:bbbb:cccc:dddd:eeee:1111. If you"), "address [ip]. If you");
    assert.equal(mask("[2001:db8::1]:443 e ip:2001:db8:: fim"), "[[ip]]:443 e ip:[ip] fim");
    assert.equal(mask("::ffff:192.0.2.5"), "[ip]");
  });

  it("não mascara versão, data, hora, MAC, loopback nem código", () => {
    for (const s of [
      "node 22.23.1 e claude 2.1.196",
      "Chrome/128.0.6613.84 v 192.0.2.4 version 198.51.100.2",
      "23.12.2026 e 2026-12-23T16:42:37.118Z, às 12:34:56",
      "aa:bb:cc:dd:ee:ff",
      "std::string a::before ::add",
      "::1 0.0.0.0",
    ]) {
      assert.equal(mask(s), s);
    }
  });
});

describe("replaceIps: custo do contexto de versão (#16565)", () => {
  for (const unit of ["192.0.2.1 ", "a-"]) {
    it(`cresce sem explodir com ${JSON.stringify(unit)} repetido`, () => {
      const time = (chars: number): number => {
        const texto = `${unit.repeat(chars / unit.length)} 192.0.2.1 192.0.2.1`;
        const inicio = performance.now();
        mask(texto);
        return performance.now() - inicio;
      };
      // 8x a entrada: linear dá ~8x, quadrático ~64x
      const base = Math.max(time(10_000), 20);
      const grande = time(80_000);
      assert.ok(grande < 30 * base, `${base.toFixed(0)}ms -> ${grande.toFixed(0)}ms`);
    });
  }
});

describe("replaceIps: corte do contexto no meio de uma palavra (#16565)", () => {
  // Nenhum destes é versão com o texto inteiro à vista: o IP tem de sair em
  // qualquer distância, inclusive quando o corte cai dentro da palavra.
  for (const palavra of ["srv", "conversion", "x_subversion"]) {
    it(`mascara depois de "${palavra}" em qualquer distância do corte`, () => {
      // a partir de 1: IP colado a letra não é candidato
      for (let espacos = 1; espacos <= 90; espacos++) {
        assert.equal(mask(`${palavra}${" ".repeat(espacos)}192.0.2.1`), `${palavra}${" ".repeat(espacos)}[ip]`, `${espacos}`);
      }
    });
  }
});

describe("barreira comum das issues de alarme (#16482)", () => {
  it("nenhum argumento chega ao gh com IP", () => {
    const seen: string[] = [];
    const run = maskingGhRun((args) => {
      seen.push(...args);
      return { status: 0, stdout: "", stderr: "" };
    });
    run(["issue", "create", "--title", "bloqueio 203.0.113.9", "--body", "de 2001:db8::7 e fulano@example.com"], "/repo");
    assert.deepEqual(seen.slice(2), ["--title", "bloqueio [ip]", "--body", "de [ip] e f***[e-mail]"]);
    assert.equal(maskPersonalForPublic("203.0.113.9"), "[ip]");
  });

  it("fingerprint e marcador não levam o IP, e o marcador sobrevive à barreira", () => {
    for (const env of [{ POLL_SECRET: "segredo-de-teste" }, {}]) {
      const fp = publicAlarmFingerprint("conta:203.0.113.9", env);
      assert.ok(!fp.includes("203.0.113.9"), fp);
      assert.equal(publicAlarmFingerprint(fp, env), fp);
    }
    const marker = alarmFindingMarker("check", "conta:2001:db8::7");
    assert.ok(!marker.includes("2001:db8"), marker);
    assert.equal(maskPersonalForPublic(marker), marker);
  });
});
