/**
 * test/brevo-unrecognised-ip-alarm-6137.test.ts (#6137)
 *
 * Cobre `scripts/lib/brevo-unrecognised-ip-alarm.ts` (detecção pura + I/O
 * injetado, mesmo padrão de `test/alarm-issues.test.ts` — nenhum teste aqui
 * chama `gh` ou a rede (ipify) de verdade) e a PONTA de wiring em
 * `brevo-client.ts` (`brevoRawFetch`/`brevoGet`, análogo a
 * `test/brevo-client-quota-wiring-5697.test.ts`).
 *
 * Pedido explícito da issue:
 *   - 401 "unrecognised IP" simulado produz achado com conta/IP/URL
 *   - múltiplas chamadas falhando não geram múltiplos achados
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GhSpawnResult, GhRunFn } from "../scripts/lib/shared/gh-run.ts";
import {
  parseUnrecognisedIpBody,
  resolveBrevoAccountLabel,
  buildUnrecognisedIpFinding,
  reportUnrecognisedIpFinding,
  maybeReconcileResolvedFindings,
  loadUnrecognisedIpAlarmState,
  provesIpAllowlisted,
  AUTHORISED_IPS_URL,
  CHECK,
  unrecognisedIpFingerprint,
  maybeReportUnrecognisedIp,
  __setUnrecognisedIpAlarmTestOverrides,
  __resetUnrecognisedIpAlarmTestOverrides,
} from "../scripts/lib/brevo-unrecognised-ip-alarm.ts";
import { brevoPost, brevoGet, __waitForPendingUnrecognisedIpWork } from "../scripts/lib/brevo-client.ts";

const IP = "2001:db8:aaaa:bbbb:cccc:dddd:eeee:1111";
const UNRECOGNISED_IP_BODY = JSON.stringify({
  code: "unauthorized",
  message:
    "We have detected you are using an unrecognised IP address " +
    IP +
    ". If you performed this action make sure to add the new IP address in " +
    "this link: https://app.brevo.com/security/authorised_ips",
});
// Chave fictícia: o fingerprint usa HMAC do IP (#16482).
process.env.POLL_SECRET = "segredo-de-teste";
const FP = unrecognisedIpFingerprint("clarice", IP);
const OTHER_401_BODY = JSON.stringify({ code: "unauthorized", message: "Key not found" });

function makeFakeRun(): { run: GhRunFn; calls: string[][] } {
  const calls: string[][] = [];
  const run: GhRunFn = (args: string[]): GhSpawnResult => {
    calls.push(args);
    if (args[0] === "issue" && args[1] === "list") {
      return { status: 0, stdout: "[]", stderr: "" }; // nenhuma issue existente via marcador
    }
    if (args[0] === "issue" && args[1] === "create") {
      return { status: 0, stdout: "https://github.com/x/y/issues/9001\n", stderr: "" };
    }
    if (args[0] === "issue" && args[1] === "view") {
      return { status: 0, stdout: JSON.stringify({ state: "OPEN" }), stderr: "" };
    }
    if (args[0] === "issue" && (args[1] === "comment" || args[1] === "close" || args[1] === "reopen")) {
      return { status: 0, stdout: "", stderr: "" };
    }
    return { status: 1, stdout: "", stderr: `run() inesperado: ${JSON.stringify(args)}` };
  };
  return { run, calls };
}

// ─── Detecção (pura) ────────────────────────────────────────────────────────

describe("parseUnrecognisedIpBody (#6137, pura)", () => {
  it("extrai o IP citado no corpo do 401", () => {
    assert.equal(parseUnrecognisedIpBody(UNRECOGNISED_IP_BODY), IP);
  });

  it("IPv4 também é reconhecido", () => {
    const body = "using an unrecognised IP address 203.0.113.116. If you performed...";
    assert.equal(parseUnrecognisedIpBody(body), "203.0.113.116");
  });

  it("null pra 401 de outra causa (key inválida) — nunca vira este achado", () => {
    assert.equal(parseUnrecognisedIpBody(OTHER_401_BODY), null);
  });

  it("null pra corpo vazio/ausente", () => {
    assert.equal(parseUnrecognisedIpBody(null), null);
    assert.equal(parseUnrecognisedIpBody(""), null);
  });
});

describe("resolveBrevoAccountLabel (#6137, pura)", () => {
  it("resolve 'clarice' quando a key bate com BREVO_CLARICE_API_KEY", () => {
    const env = { BREVO_CLARICE_API_KEY: "key-clarice", BREVO_DIARIA_API_KEY: "key-diaria" };
    assert.equal(resolveBrevoAccountLabel("key-clarice", env as NodeJS.ProcessEnv), "clarice");
  });

  it("resolve 'diaria' quando a key bate com BREVO_DIARIA_API_KEY", () => {
    const env = { BREVO_CLARICE_API_KEY: "key-clarice", BREVO_DIARIA_API_KEY: "key-diaria" };
    assert.equal(resolveBrevoAccountLabel("key-diaria", env as NodeJS.ProcessEnv), "diaria");
  });

  it("'desconhecida' quando a key não bate com nenhuma env conhecida", () => {
    const env = { BREVO_CLARICE_API_KEY: "key-clarice", BREVO_DIARIA_API_KEY: "key-diaria" };
    assert.equal(resolveBrevoAccountLabel("key-outra", env as NodeJS.ProcessEnv), "desconhecida");
  });
});

describe("buildUnrecognisedIpFinding (#6137, pura)", () => {
  it("monta achado com conta, IP, endpoint, timestamp, os 2 IPs do host e a URL da allowlist", () => {
    const finding = buildUnrecognisedIpFinding({
      account: "clarice",
      ip: IP,
      endpoint: "https://api.brevo.com/v3/emailCampaigns/178",
      timestamp: new Date("2026-08-25T13:15:00.000Z"),
      hostIPv4: "203.0.113.116",
      hostIPv6: IP,
    });
    assert.equal(finding.check, CHECK);
    assert.equal(finding.fingerprint, FP);
    assert.equal(finding.family, "estado");
    assert.match(finding.title, /clarice/);
        assert.match(finding.body, /Conta Brevo: clarice/);
    assert.match(finding.body, /IPs citados pela própria resposta: 1 \(HMAC: [0-9a-f]{16}\)/);
    assert.match(finding.body, /https:\/\/api\.brevo\.com\/v3\/emailCampaigns\/178/);
    assert.match(finding.body, /2026-08-25T13:15:00\.000Z/);
    assert.match(finding.body, /IPs de saída do host resolvidos: 2 \(HMAC: /);
    assert.ok(finding.body.includes(AUTHORISED_IPS_URL));
    assert.equal(finding.priority, "P1");
  });

  it("#16482: título, corpo e fingerprint não contêm nenhum dos IPs", () => {
    const params = {
      account: "clarice" as const,
      ip: "198.51.100.7",
      endpoint: "https://api.brevo.com/v3/account",
      timestamp: new Date(),
      hostIPv4: "203.0.113.116",
      hostIPv6: IP,
    };
    for (const env of [{ POLL_SECRET: "segredo-de-teste" }, {}]) {
      const f = buildUnrecognisedIpFinding({ ...params, env });
      const publico = `${f.title}\n${f.body}\n${f.fingerprint}`;
      for (const ip of ["198.51.100.7", "203.0.113.116", IP]) assert.ok(!publico.includes(ip), ip);
    }
    const semChave = buildUnrecognisedIpFinding({ ...params, env: {} });
    assert.equal(semChave.fingerprint, "clarice:ip");
    assert.ok(!semChave.body.includes("HMAC"));
    assert.match(semChave.body, /IPs de saída do host resolvidos: 2\n/);
  });

  it("#16482: IP do host não resolvido conta como zero, nunca 'null' cru", () => {
    const finding = buildUnrecognisedIpFinding({
      account: "diaria",
      ip: IP,
      endpoint: "https://api.brevo.com/v3/account",
      timestamp: new Date(),
      hostIPv4: null,
      hostIPv6: null,
    });
    assert.ok(!finding.body.includes("null"));
    assert.match(finding.body, /IPs de saída do host resolvidos: 0/);
  });

  it("#6156 P3: account 'desconhecida' nunca interpola BREVO_DESCONHECIDA_API_KEY (env var inexistente)", () => {
    const finding = buildUnrecognisedIpFinding({
      account: "desconhecida",
      ip: IP,
      endpoint: "https://api.brevo.com/v3/account",
      timestamp: new Date(),
      hostIPv4: null,
      hostIPv6: null,
    });
    assert.ok(!finding.body.includes("BREVO_DESCONHECIDA_API_KEY"));
    assert.match(finding.body, /conta não identificada/);
  });

  it("account 'clarice'/'diaria' continuam citando o env var real no comando de confirmação", () => {
    const finding = buildUnrecognisedIpFinding({
      account: "clarice",
      ip: IP,
      endpoint: "https://api.brevo.com/v3/account",
      timestamp: new Date(),
      hostIPv4: null,
      hostIPv6: null,
    });
    assert.ok(finding.body.includes("BREVO_CLARICE_API_KEY"));
  });
});

describe("provesIpAllowlisted (#6156 P2, pura)", () => {
  it("401 nunca prova allowlist (é o próprio bloqueio)", () => {
    assert.equal(provesIpAllowlisted(401), false);
  });

  it("429 (rate limit) não prova allowlist", () => {
    assert.equal(provesIpAllowlisted(429), false);
  });

  it("5xx (erro de servidor) não prova allowlist", () => {
    assert.equal(provesIpAllowlisted(500), false);
    assert.equal(provesIpAllowlisted(503), false);
  });

  it("2xx/3xx/4xx (exceto 401/429) provam allowlist", () => {
    assert.equal(provesIpAllowlisted(200), true);
    assert.equal(provesIpAllowlisted(201), true);
    assert.equal(provesIpAllowlisted(404), true);
    assert.equal(provesIpAllowlisted(403), true);
  });
});

// ─── reportUnrecognisedIpFinding (I/O injetado) ────────────────────────────

describe("reportUnrecognisedIpFinding (#6137, I/O injetado)", () => {
  let stateDir: string;
  let statePath: string;

  beforeEach(() => {
    stateDir = mkdtempSync(join(tmpdir(), "brevo-unrec-ip-alarm-"));
    statePath = join(stateDir, "state.json");
  });

  afterEach(() => {
    rmSync(stateDir, { recursive: true, force: true });
  });

  it("cria 1 issue na 1ª chamada", () => {
    const { run, calls } = makeFakeRun();
    const finding = buildUnrecognisedIpFinding({
      account: "clarice",
      ip: IP,
      endpoint: "https://api.brevo.com/v3/account",
      timestamp: new Date(),
      hostIPv4: "1.2.3.4",
      hostIPv6: IP,
    });
    reportUnrecognisedIpFinding(finding, { cwd: "/repo", run, statePath });

    const createCalls = calls.filter((a) => a[0] === "issue" && a[1] === "create");
    assert.equal(createCalls.length, 1);
    assert.ok(!createCalls[0].some((a) => a.includes(IP)), "IP não vai ao gh");

    const state = loadUnrecognisedIpAlarmState(statePath);
    assert.equal(state[`${CHECK}:${FP}`]?.issueNumber, 9001);
  });

  it("2ª chamada com o MESMO fingerprint reusa — nunca cria uma 2ª issue", () => {
    const { run, calls } = makeFakeRun();
    const finding = buildUnrecognisedIpFinding({
      account: "clarice",
      ip: IP,
      endpoint: "https://api.brevo.com/v3/account",
      timestamp: new Date(),
      hostIPv4: "1.2.3.4",
      hostIPv6: IP,
    });

    reportUnrecognisedIpFinding(finding, { cwd: "/repo", run, statePath });
    reportUnrecognisedIpFinding(finding, { cwd: "/repo", run, statePath });
    reportUnrecognisedIpFinding(finding, { cwd: "/repo", run, statePath });

    const createCalls = calls.filter((a) => a[0] === "issue" && a[1] === "create");
    assert.equal(createCalls.length, 1, "só a 1ª chamada deveria criar issue — as demais reusam via cache");
  });

  it("auto-close (#6137): sumir por closeAfterRuns execuções fecha a issue sozinha", () => {
    const { run, calls } = makeFakeRun();
    const finding = buildUnrecognisedIpFinding({
      account: "clarice",
      ip: IP,
      endpoint: "https://api.brevo.com/v3/account",
      timestamp: new Date(),
      hostIPv4: "1.2.3.4",
      hostIPv6: IP,
    });
    // 1: cria a issue (bloqueio detectado).
    reportUnrecognisedIpFinding(finding, { cwd: "/repo", run, statePath, closeAfterRuns: 2 });
    // 2 e 3: nenhum novo achado pra esta conta (IP já autorizado) — o
    // "tick" que o wiring real dispara a cada resposta não-401 da conta.
    maybeReconcileResolvedFindings("clarice", { cwd: "/repo", run, statePath, closeAfterRuns: 2 });
    maybeReconcileResolvedFindings("clarice", { cwd: "/repo", run, statePath, closeAfterRuns: 2 });

    const commentCalls = calls.filter((a) => a[0] === "issue" && a[1] === "comment");
    const closeCalls = calls.filter((a) => a[0] === "issue" && a[1] === "close");
    assert.equal(commentCalls.length, 1, "1ª ausência deveria comentar 'não reproduz mais'");
    assert.equal(closeCalls.length, 1, "2ª ausência consecutiva (closeAfterRuns=2) deveria fechar");

    const state = loadUnrecognisedIpAlarmState(statePath);
    assert.ok(state[`${CHECK}:${FP}`]?.closedAt, "estado local deveria marcar closedAt");
  });

  it("maybeReconcileResolvedFindings nunca toca conta sem achado rastreado (fast path sem I/O)", () => {
    const { run, calls } = makeFakeRun();
    maybeReconcileResolvedFindings("diaria", { cwd: "/repo", run, statePath });
    assert.equal(calls.length, 0, "sem estado nenhum pra 'diaria', não deveria chamar gh");
  });

  it("maybeReconcileResolvedFindings escopado por conta — não mexe em achado de OUTRA conta", () => {
    const { run, calls } = makeFakeRun();
    const findingClarice = buildUnrecognisedIpFinding({
      account: "clarice",
      ip: IP,
      endpoint: "https://api.brevo.com/v3/account",
      timestamp: new Date(),
      hostIPv4: null,
      hostIPv6: null,
    });
    reportUnrecognisedIpFinding(findingClarice, { cwd: "/repo", run, statePath });
    calls.length = 0; // reseta o registro — só nos importa o que acontece a partir daqui

    // Uma chamada bem-sucedida da conta 'diaria' NUNCA deveria mexer no
    // achado aberto de 'clarice'.
    maybeReconcileResolvedFindings("diaria", { cwd: "/repo", run, statePath });
    assert.equal(calls.length, 0);

    const state = loadUnrecognisedIpAlarmState(statePath);
    assert.equal(state[`${CHECK}:${FP}`]?.closedAt, null, "achado de clarice não deveria ter sido tocado");
  });

  it("fail-soft: gh indisponível não lança (chamada Brevo real nunca é afetada)", () => {
    const failingRun: GhRunFn = () => ({ status: 1, stdout: "", stderr: "gh: not authenticated" });
    const finding = buildUnrecognisedIpFinding({
      account: "clarice",
      ip: IP,
      endpoint: "https://api.brevo.com/v3/account",
      timestamp: new Date(),
      hostIPv4: null,
      hostIPv6: null,
    });
    assert.doesNotThrow(() => reportUnrecognisedIpFinding(finding, { cwd: "/repo", run: failingRun, statePath }));
  });
});

describe("#16482: issue aberta com o fingerprint antigo (conta:IP)", () => {
  const finding = () =>
    buildUnrecognisedIpFinding({
      account: "clarice",
      ip: IP,
      endpoint: "https://api.brevo.com/v3/account",
      timestamp: new Date(),
      hostIPv4: null,
      hostIPv6: null,
    });

  it("pelo estado local: reusa a issue e renomeia a chave", () => {
    const dir = mkdtempSync(join(tmpdir(), "brevo-ip-legado-"));
    try {
      const statePath = join(dir, "state.json");
      const legado = `${CHECK}:clarice:${IP}`;
      writeFileSync(statePath, JSON.stringify({ [legado]: { issueNumber: 7, url: "u", missingStreak: 0, closedAt: null, family: "estado" } }));
      const { run, calls } = makeFakeRun();
      reportUnrecognisedIpFinding(finding(), { cwd: "/repo", run, statePath });
      assert.equal(calls.filter((a) => a[1] === "create" || a[1] === "close").length, 0);
      const state = loadUnrecognisedIpAlarmState(statePath);
      assert.equal(state[`${CHECK}:${FP}`]?.issueNumber, 7);
      assert.equal(state[legado], undefined);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("sem estado local: acha pelo marcador antigo, sem mandar o IP ao gh", () => {
    const dir = mkdtempSync(join(tmpdir(), "brevo-ip-legado-"));
    try {
      const calls: string[][] = [];
      const run: GhRunFn = (args: string[]) => {
        calls.push(args);
        const stdout =
          args[1] === "list"
            ? JSON.stringify([{ number: 7, url: "u", state: "OPEN", author: { login: "vjpixel", is_bot: false }, body: `<!-- alarm-finding: ${CHECK}:clarice:${IP} -->` }])
            : "";
        return { status: 0, stdout, stderr: "" };
      };
      reportUnrecognisedIpFinding(finding(), { cwd: "/repo", run, statePath: join(dir, "state.json") });
      assert.equal(calls.filter((a) => a[1] === "create").length, 0);
      assert.ok(!calls.flat().some((a) => a.includes(IP)));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ─── Wiring: brevoPost/brevoGet (mock de fetch, sem gh/rede reais) ─────────

describe("wiring em brevo-client.ts (#6137)", () => {
  let stateDir: string;
  let statePath: string;
  let origFetch: typeof fetch;
  let origClariceKey: string | undefined;

  beforeEach(() => {
    stateDir = mkdtempSync(join(tmpdir(), "brevo-unrec-ip-wiring-"));
    statePath = join(stateDir, "state.json");
    origFetch = globalThis.fetch;
    origClariceKey = process.env.BREVO_CLARICE_API_KEY;
    process.env.BREVO_CLARICE_API_KEY = "fake-clarice-key";
    __resetUnrecognisedIpAlarmTestOverrides();
  });

  afterEach(() => {
    globalThis.fetch = origFetch;
    if (origClariceKey === undefined) delete process.env.BREVO_CLARICE_API_KEY;
    else process.env.BREVO_CLARICE_API_KEY = origClariceKey;
    __resetUnrecognisedIpAlarmTestOverrides();
    rmSync(stateDir, { recursive: true, force: true });
  });

  it("brevoPost com 401 unrecognised IP produz achado (via brevoRawFetch) sem quebrar o erro original", async () => {
    const { run, calls } = makeFakeRun();
    __setUnrecognisedIpAlarmTestOverrides({
      run,
      statePath,
      cwd: "/repo",
      hostIps: { ipv4: "1.2.3.4", ipv6: IP },
    });
    globalThis.fetch = (async () =>
      new Response(UNRECOGNISED_IP_BODY, { status: 401 })) as unknown as typeof fetch;

    await assert.rejects(
      () => brevoPost("fake-clarice-key", "/emailCampaigns", { foo: "bar" }),
      (err: Error) => {
        // #6137: o clone pro achado não pode ter consumido o body que o
        // caller usa pra montar a mensagem de erro original.
        assert.match(err.message, /Brevo API POST/);
        assert.ok(err.message.includes(IP));
        return true;
      },
    );
    // #6156 P1: a detecção agora é fire-and-forget (nunca await'ada pelo
    // caminho de fetch) — o teste precisa esperar o trabalho pendente antes
    // de checar `calls`, senão a asserção corre uma race contra o `gh`
    // simulado.
    await __waitForPendingUnrecognisedIpWork();

    const createCalls = calls.filter((a) => a[0] === "issue" && a[1] === "create");
    assert.equal(createCalls.length, 1);
    assert.ok(createCalls[0].some((a) => a.includes("clarice")) && !createCalls[0].some((a) => a.includes(IP)));
  });

  it("brevoGet com 401 unrecognised IP também produz achado (caminho separado de brevoRawFetch)", async () => {
    const { run, calls } = makeFakeRun();
    __setUnrecognisedIpAlarmTestOverrides({
      run,
      statePath,
      cwd: "/repo",
      hostIps: { ipv4: "1.2.3.4", ipv6: IP },
    });
    globalThis.fetch = (async () =>
      new Response(UNRECOGNISED_IP_BODY, { status: 401 })) as unknown as typeof fetch;

    await assert.rejects(() => brevoGet("fake-clarice-key", "/emailCampaigns/178"));
    await __waitForPendingUnrecognisedIpWork();

    const createCalls = calls.filter((a) => a[0] === "issue" && a[1] === "create");
    assert.equal(createCalls.length, 1);
  });

  it("múltiplas chamadas falhando (mesma conta+IP) não geram múltiplos achados — dedup em processo", async () => {
    const { run, calls } = makeFakeRun();
    __setUnrecognisedIpAlarmTestOverrides({
      run,
      statePath,
      cwd: "/repo",
      hostIps: { ipv4: "1.2.3.4", ipv6: IP },
    });
    globalThis.fetch = (async () =>
      new Response(UNRECOGNISED_IP_BODY, { status: 401 })) as unknown as typeof fetch;

    // Simula o padrão real do incidente: N chamadas falhando em sequência
    // (retries, ou vários scripts/units diferentes na mesma janela).
    for (let i = 0; i < 5; i++) {
      await assert.rejects(() => brevoPost("fake-clarice-key", "/emailCampaigns", {}));
      await __waitForPendingUnrecognisedIpWork();
    }

    const createCalls = calls.filter((a) => a[0] === "issue" && a[1] === "create");
    assert.equal(createCalls.length, 1, "5 chamadas falhando deveriam produzir só 1 achado/issue");
  });

  it("401 de outra causa (key inválida, sem 'unrecognised IP') nunca aciona o alarme", async () => {
    const { run, calls } = makeFakeRun();
    __setUnrecognisedIpAlarmTestOverrides({ run, statePath, cwd: "/repo", hostIps: { ipv4: null, ipv6: null } });
    globalThis.fetch = (async () => new Response(OTHER_401_BODY, { status: 401 })) as unknown as typeof fetch;

    await assert.rejects(() => brevoPost("fake-clarice-key", "/emailCampaigns", {}));
    await __waitForPendingUnrecognisedIpWork();

    assert.equal(calls.length, 0, "401 sem 'unrecognised IP' não deveria chamar gh nenhuma vez");
  });

  it("resposta 200 normal nunca aciona o alarme quando não há achado rastreado (fast path)", async () => {
    const { run, calls } = makeFakeRun();
    __setUnrecognisedIpAlarmTestOverrides({ run, statePath, cwd: "/repo", hostIps: { ipv4: null, ipv6: null } });
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ id: 1 }), { status: 200, headers: { "content-type": "application/json" } })) as unknown as typeof fetch;

    await brevoPost("fake-clarice-key", "/contacts", {});
    await __waitForPendingUnrecognisedIpWork();

    assert.equal(calls.length, 0);
  });

  it("#6156 P2: 429 nunca aciona a reconciliação (não prova que a conta+IP passaram a allowlist)", async () => {
    const { run, calls } = makeFakeRun();
    __setUnrecognisedIpAlarmTestOverrides({
      run,
      statePath,
      cwd: "/repo",
      hostIps: { ipv4: "1.2.3.4", ipv6: IP },
    });

    // 1: bloqueio detectado — cria a issue.
    globalThis.fetch = (async () =>
      new Response(UNRECOGNISED_IP_BODY, { status: 401 })) as unknown as typeof fetch;
    await assert.rejects(() => brevoPost("fake-clarice-key", "/emailCampaigns", {}));
    await __waitForPendingUnrecognisedIpWork();
    assert.equal(calls.filter((a) => a[0] === "issue" && a[1] === "create").length, 1);
    calls.length = 0;

    // 2: a MESMA conta passa a receber 429 (rate limit) — NÃO prova que o
    // IP foi autorizado, então não deveria avançar o streak de "resolvido".
    globalThis.fetch = (async () =>
      new Response("", { status: 429, headers: { "retry-after": "0" } })) as unknown as typeof fetch;
    await assert.rejects(() => brevoPost("fake-clarice-key", "/emailCampaigns", {}, (_ms: number) => Promise.resolve()));
    await __waitForPendingUnrecognisedIpWork();

    assert.equal(
      calls.filter((a) => a[0] === "issue" && (a[1] === "comment" || a[1] === "close")).length,
      0,
      "429 nunca deveria acionar comment/close da issue aberta",
    );
    const state = loadUnrecognisedIpAlarmState(statePath);
    assert.equal(state[`${CHECK}:${FP}`]?.closedAt, null, "achado deveria continuar aberto após só 429s");
  });

  it("auto-close fim-a-fim (#6137): 401 cria a issue; chamadas 200 seguintes fecham sozinhas", async () => {
    const { run, calls } = makeFakeRun();
    __setUnrecognisedIpAlarmTestOverrides({
      run,
      statePath,
      cwd: "/repo",
      // closeAfterRuns não é injetável via override — o wiring real usa o
      // default do módulo (2), o mesmo valor exercitado aqui.
      hostIps: { ipv4: "1.2.3.4", ipv6: IP },
    });

    globalThis.fetch = (async () =>
      new Response(UNRECOGNISED_IP_BODY, { status: 401 })) as unknown as typeof fetch;
    await assert.rejects(() => brevoPost("fake-clarice-key", "/emailCampaigns", {}));
    await __waitForPendingUnrecognisedIpWork();
    assert.equal(calls.filter((a) => a[0] === "issue" && a[1] === "create").length, 1);

    // IP foi autorizado — as próximas chamadas da MESMA conta voltam a 200.
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ id: 1 }), { status: 200, headers: { "content-type": "application/json" } })) as unknown as typeof fetch;
    await brevoPost("fake-clarice-key", "/contacts", {});
    await __waitForPendingUnrecognisedIpWork();
    await brevoPost("fake-clarice-key", "/contacts", {});
    await __waitForPendingUnrecognisedIpWork();

    assert.equal(calls.filter((a) => a[0] === "issue" && a[1] === "comment").length, 1);
    assert.equal(calls.filter((a) => a[0] === "issue" && a[1] === "close").length, 1);

    const state = loadUnrecognisedIpAlarmState(statePath);
    assert.ok(state[`${CHECK}:${FP}`]?.closedAt);
  });

  it("#6156 P2: dedup em-processo limpa após auto-close — o MESMO IP bloqueado de novo reabre o alarme", async () => {
    const { run, calls } = makeFakeRun();
    __setUnrecognisedIpAlarmTestOverrides({
      run,
      statePath,
      cwd: "/repo",
      hostIps: { ipv4: "1.2.3.4", ipv6: IP },
    });

    // 1: bloqueio detectado — cria a issue.
    globalThis.fetch = (async () =>
      new Response(UNRECOGNISED_IP_BODY, { status: 401 })) as unknown as typeof fetch;
    await assert.rejects(() => brevoPost("fake-clarice-key", "/emailCampaigns", {}));
    await __waitForPendingUnrecognisedIpWork();
    assert.equal(calls.filter((a) => a[0] === "issue" && a[1] === "create").length, 1);

    // 2-3: IP autorizado — 2 chamadas 200 consecutivas fecham a issue
    // (closeAfterRuns=2, default do módulo).
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ id: 1 }), { status: 200, headers: { "content-type": "application/json" } })) as unknown as typeof fetch;
    await brevoPost("fake-clarice-key", "/contacts", {});
    await __waitForPendingUnrecognisedIpWork();
    await brevoPost("fake-clarice-key", "/contacts", {});
    await __waitForPendingUnrecognisedIpWork();
    assert.ok(loadUnrecognisedIpAlarmState(statePath)[`${CHECK}:${FP}`]?.closedAt);

    // 4: o MESMO IP é bloqueado de novo (ex: allowlist revertida) — sem a
    // limpeza do dedup em-processo, isto ficaria silenciado pra sempre neste
    // processo (fingerprint já "reportado"), apesar da issue estar fechada.
    globalThis.fetch = (async () =>
      new Response(UNRECOGNISED_IP_BODY, { status: 401 })) as unknown as typeof fetch;
    await assert.rejects(() => brevoPost("fake-clarice-key", "/emailCampaigns", {}));
    await __waitForPendingUnrecognisedIpWork();

    const reopenOrCreateCalls = calls.filter(
      (a) => a[0] === "issue" && (a[1] === "create" || a[1] === "reopen"),
    );
    assert.equal(
      reopenOrCreateCalls.length,
      2,
      "recorrência após auto-close deveria reabrir/recriar o alarme, não ficar silenciada",
    );
  });
});

describe("#16599: sem POLL_SECRET, reusa a issue aberta da conta", () => {
  let dir: string;
  let statePath: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "brevo-ip-16599-"));
    statePath = join(dir, "state.json");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const params = {
    account: "clarice" as const,
    endpoint: "https://api.brevo.com/v3/account",
    timestamp: new Date("2026-12-23T12:00:00Z"),
    hostIPv4: null,
    hostIPv6: null,
  };
  const comChave = { POLL_SECRET: "segredo-de-teste" };
  const semChave = {};

  /** `gh` falso com memória: `issue list` devolve o que foi criado. */
  function fakeGh() {
    const issues: { number: number; url: string; body: string; state: string; author: { login: string } }[] = [];
    const calls: string[] = [];
    const run: GhRunFn = (args: string[]) => {
      calls.push(args[1]);
      let stdout = "";
      if (args[1] === "list") stdout = JSON.stringify(issues);
      else if (args[1] === "create") {
        const number = 9001 + issues.length;
        const url = `https://github.com/x/y/issues/${number}`;
        const body = args[args.indexOf("--body") + 1];
        issues.push({ number, url, body, state: "OPEN", author: { login: "vjpixel" } });
        stdout = `${url}\n`;
      } else if (args[1] === "view") stdout = JSON.stringify({ state: "OPEN" });
      return { status: 0, stdout, stderr: "" };
    };
    const created = () => calls.filter((c) => c === "create").length;
    return { issues, calls, run, created };
  }
  const report = (env: NodeJS.ProcessEnv, ip: string, run: GhRunFn) =>
    reportUnrecognisedIpFinding(buildUnrecognisedIpFinding({ ...params, ip, env }), { cwd: "/repo", run, statePath });

  it("pelo estado local: mesmo endereço, criada com a chave e reencontrada sem ela", () => {
    const gh = fakeGh();
    report(comChave, "192.0.2.10", gh.run);
    report(semChave, "192.0.2.10", gh.run);
    assert.equal(gh.created(), 1);
    assert.ok(!gh.calls.includes("close"));
    const entradas = Object.values(loadUnrecognisedIpAlarmState(statePath));
    assert.deepEqual(entradas.map((e) => [e.issueNumber, e.missingStreak]), [[9001, 0]]);
  });

  it("pelo marcador, sem estado local (outra máquina)", () => {
    const gh = fakeGh();
    report(comChave, "192.0.2.10", gh.run);
    rmSync(statePath);
    report(semChave, "192.0.2.10", gh.run);
    assert.equal(gh.created(), 1);
  });

  it("issue exata fechada perde para a aberta da conta", () => {
    const gh = fakeGh();
    report(semChave, "192.0.2.10", gh.run);
    gh.issues[0].state = "CLOSED";
    rmSync(statePath);
    report(comChave, "192.0.2.11", gh.run); // reabre a `conta:ip` pelo marcador antigo
    gh.issues.push({ ...gh.issues[0], number: 9002, state: "OPEN", body: "<!-- alarm-finding: brevo-unrecognised-ip:clarice:ip-0123456789abcdef -->" });
    rmSync(statePath);
    gh.calls.length = 0;
    report(semChave, "192.0.2.10", gh.run);
    assert.ok(!gh.calls.includes("reopen") && !gh.calls.includes("create"), gh.calls.join(","));
    assert.equal(Object.values(loadUnrecognisedIpAlarmState(statePath))[0].issueNumber, 9002);
  });

  it("não adota a issue aberta de OUTRA conta", () => {
    const gh = fakeGh();
    report(comChave, "192.0.2.10", gh.run);
    reportUnrecognisedIpFinding(
      buildUnrecognisedIpFinding({ ...params, account: "diaria", ip: "192.0.2.10", env: semChave }),
      { cwd: "/repo", run: gh.run, statePath },
    );
    assert.equal(gh.created(), 2);
  });

  it("o corpo sem chave registra o limite da conta inteira; com chave não", () => {
    const corpo = (env: NodeJS.ProcessEnv) => buildUnrecognisedIpFinding({ ...params, ip: "192.0.2.10", env }).body;
    assert.match(corpo(semChave), /vale para a\nconta inteira/);
    assert.ok(!corpo(comChave).includes("conta inteira"));
  });

  it("#16697: relatar um bloqueio não avança as outras entradas abertas, de nenhuma conta", () => {
    const gh = fakeGh();
    report(comChave, "192.0.2.10", gh.run);
    report(comChave, "192.0.2.11", gh.run); // mesma conta, outro endereço
    reportUnrecognisedIpFinding(
      buildUnrecognisedIpFinding({ ...params, account: "diaria", ip: "192.0.2.12", env: comChave }),
      { cwd: "/repo", run: gh.run, statePath },
    );
    const antes = loadUnrecognisedIpAlarmState(statePath);
    gh.calls.length = 0;
    for (let i = 0; i < 3; i++) report(comChave, "192.0.2.10", gh.run);
    assert.ok(!gh.calls.includes("comment") && !gh.calls.includes("close"), gh.calls.join(","));
    assert.deepEqual(loadUnrecognisedIpAlarmState(statePath), antes);
  });

  it("#16697: duas entradas na mesma issue, relatar uma não mexe na outra nem fecha a issue", () => {
    const gh = fakeGh();
    report(semChave, "192.0.2.10", gh.run); // corpo com o marcador antigo `conta:ip`
    rmSync(statePath);
    report(comChave, "192.0.2.10", gh.run);
    report(comChave, "192.0.2.11", gh.run); // cai na mesma issue pelo marcador
    const state = loadUnrecognisedIpAlarmState(statePath);
    const [a, b] = ["192.0.2.10", "192.0.2.11"].map((ip) => `${CHECK}:${unrecognisedIpFingerprint("clarice", ip, comChave)}`);
    assert.deepEqual([state[a].issueNumber, state[b].issueNumber], [9001, 9001]);
    // `b` já com uma ausência: no código antigo, o relato seguinte de `a` fechava a issue.
    writeFileSync(statePath, JSON.stringify({ ...state, [b]: { ...state[b], missingStreak: 1 } }));
    gh.calls.length = 0;
    report(comChave, "192.0.2.10", gh.run);
    assert.ok(!gh.calls.includes("close"), gh.calls.join(","));
    assert.equal(loadUnrecognisedIpAlarmState(statePath)[b].missingStreak, 1);
    assert.equal(loadUnrecognisedIpAlarmState(statePath)[b].closedAt, null);
  });

  it("depois de fechada, o mesmo processo volta a relatar", async () => {
    const gh = fakeGh();
    delete process.env.POLL_SECRET;
    try {
      // issue da conta criada antes, com a chave: o relato sem chave a adota
      reportUnrecognisedIpFinding(
        buildUnrecognisedIpFinding({ ...params, account: "desconhecida", ip: "192.0.2.10", env: comChave }),
        { cwd: "/repo", run: gh.run, statePath },
      );
      __setUnrecognisedIpAlarmTestOverrides({ run: gh.run, statePath, cwd: "/repo", hostIps: { ipv4: null, ipv6: null } });
      const res = () => new Response("using an unrecognised IP address 192.0.2.10. If you", { status: 401 });
      const relatar = () => maybeReportUnrecognisedIp("https://api.brevo.com/v3/account", "chave-qualquer", res());
      await relatar();
      maybeReconcileResolvedFindings("desconhecida");
      maybeReconcileResolvedFindings("desconhecida");
      gh.calls.length = 0;
      await relatar();
      assert.ok(gh.calls.length > 0, "segundo relato foi engolido pelo dedup em processo");
    } finally {
      process.env.POLL_SECRET = "segredo-de-teste";
      __resetUnrecognisedIpAlarmTestOverrides();
    }
  });
});


describe("runner padrão recusa gh na suíte (#16711)", () => {
  for (const nodeContext of ["child-v8", undefined]) {
    it(`recusa sem run injetado (NODE_TEST_CONTEXT=${nodeContext ?? "ausente"})`, () => {
      const dir = mkdtempSync(join(tmpdir(), "brevo-test-guard-16711-"));
      const marker = join(dir, "gh-called");
      const saved = { PATH: process.env.PATH, NODE_TEST_CONTEXT: process.env.NODE_TEST_CONTEXT, DIARIA_TEST_SUITE: process.env.DIARIA_TEST_SUITE };
      const errors: string[] = [];
      const originalError = console.error;
      try {
        // Binário sentinela: até uma regressão nunca alcança o gh autenticado.
        writeFileSync(join(dir, "gh"), `#!/bin/sh\nprintf called > '${marker}'\nexit 1\n`, { mode: 0o755 });
        process.env.PATH = dir;
        process.env.DIARIA_TEST_SUITE = "1";
        if (nodeContext) process.env.NODE_TEST_CONTEXT = nodeContext;
        else delete process.env.NODE_TEST_CONTEXT;
        console.error = (...args) => { errors.push(args.join(" ")); };
        __resetUnrecognisedIpAlarmTestOverrides();
        const finding = buildUnrecognisedIpFinding({
          account: "clarice", ip: IP, endpoint: "/contacts", timestamp: new Date(), hostIPv4: null, hostIPv6: null,
        });
        assert.equal(reportUnrecognisedIpFinding(finding, { cwd: dir, statePath: join(dir, "state.json") }), false);
        assert.equal(existsSync(marker), false, "gh não pode ser spawnado");
        assert.match(errors.join("\n"), /RECUSADO.*contexto de teste/);
      } finally {
        console.error = originalError;
        for (const [key, value] of Object.entries(saved)) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
        __resetUnrecognisedIpAlarmTestOverrides();
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }
});
