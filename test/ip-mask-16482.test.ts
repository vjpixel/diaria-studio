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

describe("replaceIps: formatos que escapavam (#16599)", () => {
  const V6 = "2001:db8:aaaa:bbbb:cccc:dddd:eeee:1111";
  const casos: [string, string][] = [
    // `\n` literal e outros escapes de JSON
    ["erro\\n192.0.2.1 fim", "erro\\n[ip] fim"],
    ["erro\\n2001:db8::1 fim", "erro\\n[ip] fim"],
    ["erro\\t2001:db8::1\\n192.0.2.1", "erro\\t[ip]\\n[ip]"],
    ["\\b2001:db8::1 \\f192.0.2.1", "\\b[ip] \\f[ip]"],
    ["ip\\u003d192.0.2.1 e ip\\u003d2001:db8::1", "ip\\u003d[ip] e ip\\u003d[ip]"],
    // URL codificada
    ["?ip%3D192.0.2.1&x=1", "?ip%3D[ip]&x=1"],
    ["?ip%3d2001:db8::1%26", "?ip%3d[ip]%26"],
    // rótulo hexadecimal
    [`cafe:${V6}`, "cafe:[ip]"],
    [`dead:${V6}.`, "dead:[ip]."],
    ["src:cafe:2001:db8:a:b:c:d:e:1", "src:cafe:[ip]"],
    // ponto e letra depois, `_` antes e depois
    ["2001:db8::1.log", "[ip].log"],
    ["2001:db8::1.backup", "[ip].backup"],
    ["::ffff:192.0.2.5.txt", "[ip].txt"],
    ["ip_2001:db8::1 e 2001:db8::1_old", "ip_[ip] e [ip]_old"],
    ["2001:db8::_x", "[ip]_x"],
    ["fim.2001:db8::1 face.2001:db8::1", "fim.[ip] face.[ip]"],
    ['"ip":2001:db8::1 ip:::1a _:2001:db8::1', '"ip":[ip] ip:[ip] _:[ip]'],
    ["de 2001:db8::1:: e 2001:db8:::", "de [ip]:: e [ip]:"],
  ];
  for (const [entrada, saida] of casos) {
    it(JSON.stringify(entrada), () => assert.equal(mask(entrada), saida));
  }

  it("continua sem mascarar versão, data, hora, hash, MAC nem código", () => {
    for (const s of [
      "v22.23.1 Chrome/128.0.6613.84 pacote-x==1.2.3.4",
      "erro\\n23.12.2026 às\\n12:34:56.789 e%3D2026-12-23T16:42:37.118Z",
      "sha256:9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
      "MAC\\naa:bb:cc:dd:ee:ff mac_aa:bb:cc:dd:ee:ff aa:bb:cc:dd:ee:ff.log",
      "impressão aa:bb:cc:dd:ee:ff:00:11:22 e AB:CD:EF:01:23:45:67:89:AB:CD:EF:01:23:45:67:89:AB:CD:EF:01",
      "std::string x::a1b a::before ::add Foo::bar_1",
      "%3D::1 \\n127.0.0.1 ::1_x",
    ]) {
      assert.equal(mask(s), s);
    }
  });
});

describe("replaceIps: custo linear em entrada adversa de 100 mil caracteres (#16599)", () => {
  const unidades = ["a:", "1:", ":", ".", "a.", "1.", "::1.", "1::.", "%3D", "\\n", "\\u003d", "cafe:1:", "a::1 ", "192.0.2.", "f:_", "::ffff:192.0.2.5:443 ", "::ffff:192.0.2.5:", "1.1.1.1."];
  for (const unit of unidades) {
    it(JSON.stringify(unit), () => {
      const texto = unit.repeat(Math.ceil(100_000 / unit.length));
      const inicio = performance.now();
      mask(texto);
      mask(`x${texto}g`);
      const ms = performance.now() - inicio;
      // folga larga para CI carregada; o quadrático passa de vários segundos
      assert.ok(ms < 1500, `${ms.toFixed(0)}ms`);
    });
  }
});

describe("replaceIps: IPv4 mapeado em IPv6 não deixa octeto (#16599)", () => {
  const casos: [string, string][] = [];
  for (const ip of ["::ffff:192.0.2.5", "64:ff9b::192.0.2.33"]) {
    casos.push([ip, "[ip]"], [`${ip}:443`, "[ip]:443"], [`${ip}x`, "[ip]x"], [`${ip}x:443`, "[ip]x:443"]);
    casos.push([`de ${ip}:443.`, "de [ip]:443."], [`${ip}:443.log`, "[ip]:443.log"]);
  }
  casos.push(["addr:::ffff:192.0.2.5:443", "addr:[ip]:443"]);
  for (const [entrada, saida] of casos) {
    it(JSON.stringify(entrada), () => assert.equal(mask(entrada), saida));
  }
});

describe("replaceIps: IPv4 completo antes de `:` (#16599)", () => {
  const casos: [string, string][] = [
    ["203.0.113.77::", "[ip]::"],
    ["203.0.113.77::1", "[ip]::1"],
    ["rsync 203.0.113.77::d1", "rsync [ip]::d1"],
    ["203.0.113.77:2001:db8::1", "[ip]:[ip]"],
  ];
  for (const [entrada, saida] of casos) {
    it(JSON.stringify(entrada), () => assert.equal(mask(entrada), saida));
  }
});

describe("replaceIps: nenhum octeto de IPv4 completo sobra (#16599)", () => {
  const ips = ["192.0.2.5", "198.51.100.77", "203.0.113.250"];
  const mapeados = ["::ffff:", "64:ff9b::"];
  const prefixos = ["", "de ", "ip:", "x=", "[", "\\n", "%3D", "cafe:", ...mapeados];
  const letra = ["x", "x:443"];
  const sufixos = ["", ".", "]", "::", "::1", "::d1", ":", ":443", ":2001:db8::1", "::2001:db8::1", ".log", "_a", ...letra];
  // o token que começa por letra pega a troca que cola no IPv4 e o esconde da 2ª regra
  for (const token of ["[ip]", "ip-0a1b"]) {
    it(`troca por ${token}`, () => {
      for (const ip of ips) {
        for (const prefixo of prefixos) {
          for (const sufixo of sufixos) {
            const entrada = `${prefixo}${ip}${sufixo}`;
            const saida = replaceIps(entrada, () => token);
            // IPv4 puro colado a letra não é candidato: fica inteiro, nunca em parte
            if (letra.includes(sufixo) && !mapeados.includes(prefixo)) assert.equal(saida, entrada);
            else assert.doesNotMatch(saida, /\d+\.\d+/, `${entrada} -> ${saida}`);
          }
        }
      }
    });
  }
});
