/**
 * test/publish-monthly-apoiadores-kit.test.ts (#7633)
 *
 * Cobre `scripts/publish-monthly-apoiadores-kit.ts` — o Passo 2 da skill
 * `/diaria-mensal-apoiadores` no canal atual (Kit), sucessor do publisher
 * Brevo (#4593, que nunca chegou a criar uma campanha real).
 *
 * O que os testes travam, e por que cada um importa:
 *
 *   - **`send_at` só pela regra/override e sempre com filtro de tag.** Desde
 *     o #9473 o default agenda no 1º sábado do mês de envio, 06:00 BRT,
 *     quando faltam >=24h; rascunho (`send_at: null`) caso contrário ou com
 *     `--draft`. `send_at` presente agenda um envio real; `subscriber_filter` ausente/vazio no Kit
 *     significa BASE INTEIRA (#6126) — o conteúdo exclusivo de apoiador indo
 *     pra todo mundo. Os dois são verificados por chave, não por substring.
 *   - **`public: false`.** A anual e a diária passam `public: true` pra ganhar
 *     `public_url` (#6323); aqui isso publicaria na web a recompensa paga.
 *   - **Guards de audiência antes de criar.** Tag não resolvida ou vazia =>
 *     exit(2) e NENHUMA criação.
 *   - **Idempotência.** `kitBroadcastId` já gravado ou ciclo `sent` bloqueiam
 *     sem `--force`; após criar, o id vai pro state.
 *
 * `main()` recebe todos os deps injetados (render, state, ops do Kit) —
 * `monthlyDir()` resolve sempre contra `data/monthly/` REAL e não é
 * fixture-ável, mesma limitação aceita pelos testes do publisher Brevo.
 */
import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildApoiadoresKitBroadcastInput,
  buildApoiadoresKitDescription,
  main,
  resolveApoiadoresSendAt,
  verifyAudienceFilter,
  checkLiveBroadcastUpdatable,
  decideUpdateKitAction,
  resolveApoiadoresUpdateSendAt,
  sameInstant,
  verifyUpdatedContent,
  type ApoiadoresKitDeps,
  type RereadBroadcast,
  type ApoiadoresKitEmailContent,
} from "../scripts/publish-monthly-apoiadores-kit.ts";
import type { RenderedMonthlyApoiadoresKitEmail } from "../scripts/render-monthly-apoiadores-kit.ts";
import type { ApoiadoresState } from "../scripts/lib/mensal/monthly-apoiadores-state.ts";
import { buildTagFilter, KitCorruptedTextError, type CreateBroadcastInput, type UpdateBroadcastInput } from "../scripts/lib/kit-broadcasts.ts";
import { resolveApoiadoresAudience } from "../scripts/lib/mensal/apoiadores-kit-channel.ts";
import { DEFAULT_MONTHLY_SEND_SCHEDULE } from "../scripts/lib/mensal/monthly-send-schedule.ts";

const CONTENT: ApoiadoresKitEmailContent = {
  subject: "Assunto de teste",
  previewText: "Preview de teste",
  html: "<html><body>oi</body></html>",
};

const FAKE_RENDERED: RenderedMonthlyApoiadoresKitEmail = {
  cycle: "2607-08",
  yymm: "2607",
  subject: CONTENT.subject,
  previewText: CONTENT.previewText,
  html: CONTENT.html,
  htmlPath: "/fake/path/apoiadores-kit-preview.html",
};

/**
 * #7651: o builder passou a exigir `ResolvedAudienceTag` — prova de tipo de que
 * os 3 guards de audiência rodaram. Os testes constroem a prova pelo caminho
 * REAL (`resolveApoiadoresAudience` sobre os 3 resultados), não por cast: se
 * amanhã a função exigir um 4º guard, estes testes quebram, que é o ponto.
 */
const AUDIENCIA = resolveApoiadoresAudience(
  { ok: true, tagName: "apoio-mensal" },
  { ok: true, tagId: 42 },
  { ok: true, memberCount: 8 }, // #7681: o guard devolve o tamanho que validou
)!;

describe("#7633 — buildApoiadoresKitBroadcastInput", () => {
  it("monta subject/content/preview_text/description a partir do render e do ciclo", () => {
    const input = buildApoiadoresKitBroadcastInput(CONTENT, "2607-08", AUDIENCIA);
    assert.equal(input.subject, CONTENT.subject);
    assert.equal(input.content, CONTENT.html);
    assert.equal(input.preview_text, CONTENT.previewText);
    assert.equal(input.description, "diar.ia.br mensal apoiadores — 2607-08");
  });

  it("send_at é null por padrão — rascunho, nunca agenda sem --schedule", () => {
    const input = buildApoiadoresKitBroadcastInput(CONTENT, "2607-08", AUDIENCIA);
    assert.equal(input.send_at, null);
  });

  it("#7867 item 1: send_at recebe o horário passado quando scheduleAt é dado", () => {
    const input = buildApoiadoresKitBroadcastInput(CONTENT, "2607-08", AUDIENCIA, "2026-09-15T10:00:00-03:00");
    assert.equal(input.send_at, "2026-09-15T10:00:00-03:00");
  });

  it("subscriber_filter é SEMPRE a tag resolvida — nunca vazio (vazio = base inteira, #6126)", () => {
    const input = buildApoiadoresKitBroadcastInput(CONTENT, "2607-08", AUDIENCIA);
    assert.deepEqual(input.subscriber_filter, [{ all: [{ type: "tag", ids: [42] }] }]);
  });

  it("public: false — a recompensa de apoiador não vira página pública (diferente da anual/diária)", () => {
    assert.equal(buildApoiadoresKitBroadcastInput(CONTENT, "2607-08", AUDIENCIA).public, false);
  });

  it("buildApoiadoresKitDescription inclui o ciclo pra rastreabilidade no painel", () => {
    assert.equal(buildApoiadoresKitDescription("2607-08"), "diar.ia.br mensal apoiadores — 2607-08");
  });
});

// ── main() — deps injetados ────────────────────────────────────────────────

const originalExit = process.exit;
const originalArgv = process.argv;
let exitCode: number | null = null;

function mockProcessExit(): void {
  exitCode = null;
  // Sem `@ts-expect-error`: o corpo sempre lança, então o retorno infere
  // `never` e a atribuição já bate com `process.exit` — a diretiva ficaria
  // "não usada" e o typecheck-ratchet trataria isso como erro novo.
  process.exit = (code?: number) => {
    exitCode = code ?? 0;
    throw new Error("__mocked_exit__");
  };
}

function mkTmpRoot(): string {
  return mkdtempSync(join(tmpdir(), "publish-monthly-apoiadores-kit-test-"));
}

function writePlatformConfig(root: string, audienceTag: string | null): void {
  const cfg = audienceTag === null ? {} : { kit_apoiadores: { audience_tag: audienceTag } };
  writeFileSync(join(root, "platform.config.json"), JSON.stringify(cfg), "utf8");
}

interface Spy {
  deps: ApoiadoresKitDeps;
  created: CreateBroadcastInput[];
  written: { dir: string; state: ApoiadoresState }[];
  renderCalls: string[];
}

/** Deps felizes por padrão; cada teste sobrescreve só o que quer estressar. */
function makeSpy(overrides: Partial<ApoiadoresKitDeps> = {}, existing: ApoiadoresState | null = null): Spy {
  const created: CreateBroadcastInput[] = [];
  const written: { dir: string; state: ApoiadoresState }[] = [];
  const renderCalls: string[] = [];
  const deps: ApoiadoresKitDeps = {
    renderEmail: (cycle) => {
      renderCalls.push(cycle);
      return FAKE_RENDERED;
    },
    readState: () => existing,
    writeState: (dir, state) => written.push({ dir, state }),
    // #16449: sem intenção aberta por padrão (os casos vivem em publish-monthly-apoiadores-intent-16449).
    readIntent: () => null,
    writeIntent: () => {},
    clearIntent: () => {},
    listBroadcasts: async () => ({ broadcasts: [], truncated: false }),
    findTagId: async () => 42,
    countTagMembers: async () => 7,
    createBroadcast: async (input) => {
      created.push(input);
      return { id: 999 };
    },
    // Default do caminho feliz: a releitura ecoa exatamente o filtro enviado
    // e, como o Kit, o status/send_at do broadcast criado (#12739: o `sent`
    // do state passou a depender do agendamento confirmado na releitura).
    getBroadcast: async () => {
      const last = created[created.length - 1];
      const sendAt = last?.send_at ?? null;
      return {
        subscriber_filter: [{ all: [{ type: "tag", ids: [42] }] }],
        status: sendAt ? "scheduled" : "draft",
        send_at: sendAt,
      };
    },
    // #11813: o caminho de criação nunca atualiza — falha alto se chamado.
    updateBroadcast: async () => {
      throw new Error("updateBroadcast não deveria ser chamado fora do --update");
    },
    // #9473: relógio FIXO bem depois do 1º sábado de ago/2026 (envio do ciclo
    // 2607-08 pela regra) — sem --schedule/--draft, a regra cai pra RASCUNHO
    // por "já passou", que é o que os testes pré-#9473 abaixo assumem.
    now: () => new Date("2030-01-01T00:00:00Z"),
    ...overrides,
  };
  return { deps, created, written, renderCalls };
}

function silenceStderr(): () => void {
  const real = process.stderr.write.bind(process.stderr);
  process.stderr.write = (() => true) as typeof process.stderr.write;
  return () => {
    process.stderr.write = real;
  };
}

describe("#7633 — main()", () => {
  afterEach(() => {
    process.exit = originalExit;
    process.argv = originalArgv;
    delete process.env.KIT_API_KEY;
  });

  it("cria o broadcast como rascunho e grava o kitBroadcastId no state", async () => {
    const root = mkTmpRoot();
    const restore = silenceStderr();
    try {
      writePlatformConfig(root, "apoio-mensal");
      process.env.KIT_API_KEY = "fake_key";
      process.argv = ["node", "publish-monthly-apoiadores-kit.ts", "--cycle", "2607-08"];
      mockProcessExit();

      const spy = makeSpy();
      await main(root, spy.deps);

      assert.equal(exitCode, null, "não deveria ter chamado process.exit");
      assert.deepEqual(spy.renderCalls, ["2607-08"]);
      assert.equal(spy.created.length, 1);
      assert.equal(spy.created[0].send_at, null);
      assert.deepEqual(spy.created[0].subscriber_filter, [{ all: [{ type: "tag", ids: [42] }] }]);
      // #7867 item 2: preview FIXO, nunca o `previewText` derivado do
      // render (`FAKE_RENDERED.previewText` = "Preview de teste").
      assert.equal(spy.created[0].preview_text, "Exclusivo para apoiadores");
      assert.equal(spy.written.length, 1);
      assert.equal(spy.written[0].state.kitBroadcastId, 999);
      assert.equal(spy.written[0].state.status, "draft_prepared");
    } finally {
      restore();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("audience_tag ausente na config: exit(2), sem render e sem criação — vale até em --dry-run", async () => {
    const root = mkTmpRoot();
    const restore = silenceStderr();
    try {
      writePlatformConfig(root, null);
      process.env.KIT_API_KEY = "fake_key";
      process.argv = ["node", "publish-monthly-apoiadores-kit.ts", "--cycle", "2607-08", "--dry-run"];
      mockProcessExit();

      const spy = makeSpy();
      await assert.rejects(() => main(root, spy.deps), /__mocked_exit__/);
      assert.equal(exitCode, 2);
      assert.deepEqual(spy.renderCalls, [], "sem audiência configurada não faz sentido nem renderizar");
      assert.equal(spy.created.length, 0);
    } finally {
      restore();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("tag não existe no Kit (findTagId -> null): exit(2), NENHUM broadcast criado", async () => {
    const root = mkTmpRoot();
    const restore = silenceStderr();
    try {
      writePlatformConfig(root, "apoio-mensal");
      process.env.KIT_API_KEY = "fake_key";
      process.argv = ["node", "publish-monthly-apoiadores-kit.ts", "--cycle", "2607-08"];
      mockProcessExit();

      const spy = makeSpy({ findTagId: async () => null });
      await assert.rejects(() => main(root, spy.deps), /__mocked_exit__/);
      assert.equal(exitCode, 2);
      assert.equal(spy.created.length, 0, "tag não resolvida NUNCA pode virar broadcast (filtro vazio = base inteira)");
    } finally {
      restore();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("tag resolvida mas VAZIA: exit(2), NENHUM broadcast criado", async () => {
    const root = mkTmpRoot();
    const restore = silenceStderr();
    try {
      writePlatformConfig(root, "apoio-mensal");
      process.env.KIT_API_KEY = "fake_key";
      process.argv = ["node", "publish-monthly-apoiadores-kit.ts", "--cycle", "2607-08"];
      mockProcessExit();

      const spy = makeSpy({ countTagMembers: async () => 0 });
      await assert.rejects(() => main(root, spy.deps), /__mocked_exit__/);
      assert.equal(exitCode, 2);
      assert.equal(spy.created.length, 0);
    } finally {
      restore();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("KIT_API_KEY ausente: exit(2) sem criar nada", async () => {
    const root = mkTmpRoot();
    const restore = silenceStderr();
    try {
      writePlatformConfig(root, "apoio-mensal");
      delete process.env.KIT_API_KEY;
      process.argv = ["node", "publish-monthly-apoiadores-kit.ts", "--cycle", "2607-08"];
      mockProcessExit();

      const spy = makeSpy();
      await assert.rejects(() => main(root, spy.deps), /__mocked_exit__/);
      assert.equal(exitCode, 2);
      assert.equal(spy.created.length, 0);
    } finally {
      restore();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("--dry-run: renderiza e reporta, mas NUNCA toca o Kit nem o state", async () => {
    const root = mkTmpRoot();
    const restore = silenceStderr();
    try {
      writePlatformConfig(root, "apoio-mensal");
      // Sem KIT_API_KEY de propósito: dry-run não pode exigir credencial.
      delete process.env.KIT_API_KEY;
      process.argv = ["node", "publish-monthly-apoiadores-kit.ts", "--cycle", "2607-08", "--dry-run"];
      mockProcessExit();

      let readStateCalls = 0;
      const spy = makeSpy({
        readState: () => {
          readStateCalls++;
          return null;
        },
      });
      await main(root, spy.deps);

      assert.equal(exitCode, null);
      assert.deepEqual(spy.renderCalls, ["2607-08"]);
      assert.equal(spy.created.length, 0, "dry-run nunca cria broadcast");
      assert.equal(spy.written.length, 0, "dry-run nunca grava state");
      assert.equal(readStateCalls, 0, "dry-run nunca lê o state — preview local é sempre seguro de repetir");
    } finally {
      restore();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("idempotência: kitBroadcastId já gravado bloqueia com exit(2) e não cria um 2º rascunho", async () => {
    const root = mkTmpRoot();
    const restore = silenceStderr();
    try {
      writePlatformConfig(root, "apoio-mensal");
      process.env.KIT_API_KEY = "fake_key";
      process.argv = ["node", "publish-monthly-apoiadores-kit.ts", "--cycle", "2607-08"];
      mockProcessExit();

      const existing: ApoiadoresState = {
        cycle: "2607-08",
        status: "draft_prepared",
        preparedAt: "2026-08-04T10:00:00.000Z",
        sentAt: null,
        htmlPath: "/x/y.html",
        subject: "Assunto",
        segments: [],
        brevoCampaignId: null,
        kitBroadcastId: 111,
        kitAudienceVerified: null,
      };
      const spy = makeSpy({}, existing);
      await assert.rejects(() => main(root, spy.deps), /__mocked_exit__/);
      assert.equal(exitCode, 2);
      assert.equal(spy.created.length, 0);
      assert.deepEqual(spy.renderCalls, [], "guard de idempotência roda ANTES do render");
    } finally {
      restore();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("--force ignora a idempotência e cria outro rascunho", async () => {
    const root = mkTmpRoot();
    const restore = silenceStderr();
    try {
      writePlatformConfig(root, "apoio-mensal");
      process.env.KIT_API_KEY = "fake_key";
      process.argv = ["node", "publish-monthly-apoiadores-kit.ts", "--cycle", "2607-08", "--force"];
      mockProcessExit();

      const existing: ApoiadoresState = {
        cycle: "2607-08",
        status: "draft_prepared",
        preparedAt: "2026-08-04T10:00:00.000Z",
        sentAt: null,
        htmlPath: "/x/y.html",
        subject: "Assunto",
        segments: [],
        brevoCampaignId: null,
        kitBroadcastId: 111,
        kitAudienceVerified: null,
      };
      const spy = makeSpy({}, existing);
      await main(root, spy.deps);

      assert.equal(spy.created.length, 1);
      assert.equal(spy.written[0].state.kitBroadcastId, 999, "o id novo substitui o anterior no registro");
    } finally {
      restore();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("TOCTOU: ciclo marcado 'sent' durante a criação -> lança e NÃO sobrescreve o state", async () => {
    const root = mkTmpRoot();
    const restore = silenceStderr();
    try {
      writePlatformConfig(root, "apoio-mensal");
      process.env.KIT_API_KEY = "fake_key";
      process.argv = ["node", "publish-monthly-apoiadores-kit.ts", "--cycle", "2607-08"];
      mockProcessExit();

      const sentLater: ApoiadoresState = {
        cycle: "2607-08",
        status: "sent",
        preparedAt: "2026-08-04T10:00:00.000Z",
        sentAt: "2026-08-04T11:00:00.000Z",
        htmlPath: "/x/y.html",
        subject: "Assunto",
        segments: [],
        brevoCampaignId: null,
        kitBroadcastId: null,
        kitAudienceVerified: null,
      };
      let readCount = 0;
      const spy = makeSpy({
        // 1ª leitura (guard) devolve "nada ainda"; a 2ª (pré-escrita) já vê o
        // --mark-sent concorrente.
        readState: () => (readCount++ === 0 ? null : sentLater),
      });

      await assert.rejects(() => main(root, spy.deps), /race de idempotência/);
      assert.equal(spy.created.length, 1, "o broadcast chegou a ser criado — é justamente o cenário do aviso");
      assert.equal(spy.written.length, 0, "o state 'sent' NUNCA pode ser sobrescrito de volta pra draft_prepared");
    } finally {
      restore();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

// ── verificação de audiência pós-criação (#7633) ───────────────────────────
//
// O 2xx da criação não prova que o `subscriber_filter` pegou. Este bloco é a
// tradução direta do achado do silent-failure-hunter: sem releitura, um Kit
// que aceitasse a chamada e ignorasse o filtro produziria um rascunho mirando
// a base INTEIRA, e o script reportaria sucesso.

describe("#7633 — verifyAudienceFilter", () => {
  const expected = buildTagFilter(42);

  it("filtro relido idêntico -> verified true", () => {
    assert.deepEqual(verifyAudienceFilter([{ all: [{ type: "tag", ids: [42] }] }], expected), { verified: true });
  });

  it("filtro relido DIFERENTE -> verified false, com o esperado e o recebido na razão", () => {
    const r = verifyAudienceFilter([{ all: [{ type: "tag", ids: [7] }] }], expected);
    assert.equal(r.verified, false);
    if (r.verified === false) {
      assert.match(r.reason, /DIVERGENTE/);
      assert.match(r.reason, /42/);
      assert.match(r.reason, /7/);
    }
  });

  it("filtro VAZIO relido -> verified false (vazio no Kit = base inteira, o pior caso)", () => {
    const r = verifyAudienceFilter([], expected);
    assert.equal(r.verified, false);
  });

  it("campo ausente na releitura -> verified null (não confirmável), nunca true", () => {
    const r = verifyAudienceFilter(undefined, expected);
    assert.equal(r.verified, null);
    if (r.verified === null) assert.match(r.reason, /NÃO confirmada/);
  });
});

describe("#7633 — main(): audiência divergente na releitura", () => {
  afterEach(() => {
    process.exit = originalExit;
    process.argv = originalArgv;
    delete process.env.KIT_API_KEY;
  });

  it("aborta ALTO, mas grava o kitBroadcastId com kitAudienceVerified:false antes (senão a reexecução duplica)", async () => {
    const root = mkTmpRoot();
    const restore = silenceStderr();
    try {
      writePlatformConfig(root, "apoio-mensal");
      process.env.KIT_API_KEY = "fake_key";
      process.argv = ["node", "publish-monthly-apoiadores-kit.ts", "--cycle", "2607-08"];
      mockProcessExit();

      const spy = makeSpy({
        // A API respondeu 2xx na criação, mas aplicou um filtro diferente.
        getBroadcast: async () => ({ subscriber_filter: [] }),
      });
      await assert.rejects(() => main(root, spy.deps), /AUDIÊNCIA NÃO CONFERE/);

      assert.equal(spy.created.length, 1, "o broadcast chegou a ser criado — é o cenário do alerta");
      assert.equal(spy.written.length, 1, "o id precisa ficar gravado, senão o guard não bloqueia a reexecução");
      assert.equal(spy.written[0].state.kitBroadcastId, 999);
      assert.equal(spy.written[0].state.kitAudienceVerified, false);
    } finally {
      restore();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("releitura que FALHA (rede) é fail-soft: grava kitAudienceVerified null e não aborta", async () => {
    const root = mkTmpRoot();
    const restore = silenceStderr();
    try {
      writePlatformConfig(root, "apoio-mensal");
      process.env.KIT_API_KEY = "fake_key";
      process.argv = ["node", "publish-monthly-apoiadores-kit.ts", "--cycle", "2607-08"];
      mockProcessExit();

      const spy = makeSpy({
        getBroadcast: async () => {
          throw new Error("ECONNRESET");
        },
      });
      await main(root, spy.deps);

      // O broadcast já existe independente da releitura — derrubar o comando
      // aqui não desfaria nada e ainda deixaria o operador sem o registro.
      assert.equal(spy.written.length, 1);
      assert.equal(spy.written[0].state.kitAudienceVerified, null);
      assert.equal(spy.written[0].state.kitBroadcastId, 999);
    } finally {
      restore();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("caminho feliz grava kitAudienceVerified:true", async () => {
    const root = mkTmpRoot();
    const restore = silenceStderr();
    try {
      writePlatformConfig(root, "apoio-mensal");
      process.env.KIT_API_KEY = "fake_key";
      process.argv = ["node", "publish-monthly-apoiadores-kit.ts", "--cycle", "2607-08"];
      mockProcessExit();

      const spy = makeSpy();
      await main(root, spy.deps);
      assert.equal(spy.written[0].state.kitAudienceVerified, true);
    } finally {
      restore();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("#7633 — main(): corrida de dois publishers", () => {
  afterEach(() => {
    process.exit = originalExit;
    process.argv = originalArgv;
    delete process.env.KIT_API_KEY;
  });

  it("outra invocação gravou um kitBroadcastId diferente durante a criação -> lança e NÃO sobrescreve", async () => {
    const root = mkTmpRoot();
    const restore = silenceStderr();
    try {
      writePlatformConfig(root, "apoio-mensal");
      process.env.KIT_API_KEY = "fake_key";
      process.argv = ["node", "publish-monthly-apoiadores-kit.ts", "--cycle", "2607-08"];
      mockProcessExit();

      const doOutro: ApoiadoresState = {
        cycle: "2607-08",
        status: "draft_prepared",
        preparedAt: "2026-08-04T10:00:00.000Z",
        sentAt: null,
        htmlPath: "/x/y.html",
        subject: "Assunto",
        segments: [],
        brevoCampaignId: null,
        kitBroadcastId: 555,
        kitAudienceVerified: true,
      };
      let readCount = 0;
      // 1ª leitura (guard de idempotência) não vê nada; a 2ª (pré-escrita) já
      // vê o rascunho que o outro processo criou em paralelo.
      const spy = makeSpy({ readState: () => (readCount++ === 0 ? null : doOutro) });

      await assert.rejects(() => main(root, spy.deps), /race de idempotência/);
      assert.equal(spy.created.length, 1, "os dois processos criaram rascunho — é justamente o que o erro relata");
      assert.equal(spy.written.length, 0, "não pode sobrescrever o id do outro processo em silêncio");
    } finally {
      restore();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

// ── #7867 item 1 — --schedule agenda e marca "sent" direto ─────────────────
//
// Sem guard de data (decisão explícita do editor, #7867) — os testes abaixo
// cobrem só o que muda: send_at agendado, status "sent" gravado sem exigir
// --mark-sent, e o caso especial em que a audiência diverge NA MESMA rodada
// agendada (broadcast já real na fila do Kit, não mais um rascunho inerte).

describe("#7867 item 1 — main() com --schedule", () => {
  afterEach(() => {
    process.exit = originalExit;
    process.argv = originalArgv;
    delete process.env.KIT_API_KEY;
  });

  it("agenda via send_at e grava status 'sent' direto, sem exigir --mark-sent", async () => {
    const root = mkTmpRoot();
    const restore = silenceStderr();
    try {
      writePlatformConfig(root, "apoio-mensal");
      process.env.KIT_API_KEY = "fake_key";
      process.argv = [
        "node",
        "publish-monthly-apoiadores-kit.ts",
        "--cycle",
        "2607-08",
        "--schedule",
        "2026-09-15T10:00:00-03:00",
      ];
      mockProcessExit();

      const spy = makeSpy();
      await main(root, spy.deps);

      assert.equal(exitCode, null);
      assert.equal(spy.created.length, 1);
      assert.equal(spy.created[0].send_at, "2026-09-15T10:00:00-03:00");
      assert.equal(spy.written.length, 1);
      assert.equal(spy.written[0].state.status, "sent", "--schedule dispensa o --mark-sent manual");
      assert.equal(spy.written[0].state.sentAt, "2026-09-15T10:00:00-03:00");
      assert.equal(spy.written[0].state.kitBroadcastId, 999);
    } finally {
      restore();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("--schedule com --dry-run mostra o horário agendado, mas não cria nem grava nada", async () => {
    const root = mkTmpRoot();
    const restore = silenceStderr();
    try {
      writePlatformConfig(root, "apoio-mensal");
      delete process.env.KIT_API_KEY;
      process.argv = [
        "node",
        "publish-monthly-apoiadores-kit.ts",
        "--cycle",
        "2607-08",
        "--dry-run",
        "--schedule",
        "2026-09-15T10:00:00-03:00",
      ];
      mockProcessExit();

      const spy = makeSpy();
      await main(root, spy.deps);

      assert.equal(exitCode, null);
      assert.equal(spy.created.length, 0);
      assert.equal(spy.written.length, 0);
    } finally {
      restore();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("--schedule com data/hora inválida: exit(1), nada renderizado nem criado", async () => {
    const root = mkTmpRoot();
    const restore = silenceStderr();
    try {
      writePlatformConfig(root, "apoio-mensal");
      process.env.KIT_API_KEY = "fake_key";
      process.argv = [
        "node",
        "publish-monthly-apoiadores-kit.ts",
        "--cycle",
        "2607-08",
        "--schedule",
        "não é uma data",
      ];
      mockProcessExit();

      const spy = makeSpy();
      await assert.rejects(() => main(root, spy.deps), /__mocked_exit__/);
      assert.equal(exitCode, 1);
      assert.deepEqual(spy.renderCalls, [], "data inválida é erro de uso, nem chega a renderizar");
      assert.equal(spy.created.length, 0);
    } finally {
      restore();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("--schedule sem valor: exit(1) (getStringArg recusa flag vazia)", async () => {
    const root = mkTmpRoot();
    const restore = silenceStderr();
    try {
      writePlatformConfig(root, "apoio-mensal");
      process.env.KIT_API_KEY = "fake_key";
      process.argv = ["node", "publish-monthly-apoiadores-kit.ts", "--cycle", "2607-08", "--schedule"];
      mockProcessExit();

      const spy = makeSpy();
      await assert.rejects(() => main(root, spy.deps), /__mocked_exit__/);
      assert.equal(exitCode, 1);
      assert.equal(spy.created.length, 0);
    } finally {
      restore();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("audiência diverge NUM broadcast --schedule: nunca marca 'sent', mesmo já agendado de verdade", async () => {
    const root = mkTmpRoot();
    const restore = silenceStderr();
    try {
      writePlatformConfig(root, "apoio-mensal");
      process.env.KIT_API_KEY = "fake_key";
      process.argv = [
        "node",
        "publish-monthly-apoiadores-kit.ts",
        "--cycle",
        "2607-08",
        "--schedule",
        "2026-09-15T10:00:00-03:00",
      ];
      mockProcessExit();

      const spy = makeSpy({
        getBroadcast: async () => ({ subscriber_filter: [] }),
      });
      await assert.rejects(() => main(root, spy.deps), /AGENDADO para 2026-09-15T10:00:00-03:00/);

      assert.equal(spy.created.length, 1, "o broadcast chegou a ser criado E agendado — é o cenário do alerta");
      assert.equal(spy.written.length, 1);
      assert.equal(spy.written[0].state.status, "draft_prepared", "audiência errada nunca vira 'sent'");
      assert.equal(spy.written[0].state.kitAudienceVerified, false);
      assert.equal(spy.written[0].state.kitBroadcastId, 999);
    } finally {
      restore();
      rmSync(root, { recursive: true, force: true });
    }
  });

  // #14012: a criação agendada detectava a audiência errada e deixava o envio
  // na fila (só o --update desagendava). Kit fake com estado: a criação agenda,
  // a releitura ecoa filtro divergente, o PATCH `send_at: null` desagenda.
  function makeStatefulCreateKit(opts: { unscheduleSticks?: boolean; patchThrows?: boolean } = {}) {
    const patches: { id: number; input: UpdateBroadcastInput }[] = [];
    let sendAt: string | null = null;
    const overrides: Partial<ApoiadoresKitDeps> = {
      createBroadcast: async (input) => {
        sendAt = input.send_at ?? null;
        return { id: 999 };
      },
      getBroadcast: async () => ({
        subscriber_filter: [],
        status: sendAt ? "scheduled" : "draft",
        send_at: sendAt,
      }),
      updateBroadcast: async (id, input) => {
        patches.push({ id, input });
        if (opts.patchThrows) throw new Error("HTTP 503");
        if (opts.unscheduleSticks !== false && "send_at" in input) sendAt = input.send_at ?? null;
      },
    };
    return { overrides, patches, liveSendAt: () => sendAt };
  }

  async function runScheduledCreate(kit: ReturnType<typeof makeStatefulCreateKit>) {
    const root = mkTmpRoot();
    const restore = silenceStderr();
    try {
      writePlatformConfig(root, "apoio-mensal");
      process.env.KIT_API_KEY = "fake_key";
      process.argv = [
        "node",
        "publish-monthly-apoiadores-kit.ts",
        "--cycle",
        "2607-08",
        "--schedule",
        "2026-09-15T10:00:00-03:00",
      ];
      mockProcessExit();
      const spy = makeSpy(kit.overrides);
      let error: unknown = null;
      try {
        await main(root, spy.deps);
      } catch (e) {
        error = e;
      }
      return { spy, error };
    } finally {
      restore();
      rmSync(root, { recursive: true, force: true });
    }
  }

  it("#14012 regressão: criação AGENDADA com audiência divergente DESAGENDA o broadcast antes de lançar", async () => {
    const kit = makeStatefulCreateKit();
    const { spy, error } = await runScheduledCreate(kit);

    assert.ok(error, "audiência divergente continua abortando alto");
    assert.match(String(error), /AUDIÊNCIA NÃO CONFERE/);
    assert.match(String(error), /DESAGENDADO/);
    assert.match(String(error), /nada será enviado/);
    assert.match(String(error), /id=999/);
    assert.deepEqual(kit.patches, [{ id: 999, input: { send_at: null } }], "um único PATCH send_at:null no broadcast criado");
    assert.equal(kit.liveSendAt(), null, "o Kit não tem mais envio na fila");
    assert.equal(spy.written.length, 1);
    assert.equal(spy.written[0].state.status, "draft_prepared", "nunca 'sent'");
    assert.equal(spy.written[0].state.kitAudienceVerified, false);
    assert.equal(spy.written[0].state.kitBroadcastId, 999);
  });

  it("#14012: desagendamento que NÃO pega na releitura -> erro ALTO nomeando o broadcast id", async () => {
    const kit = makeStatefulCreateKit({ unscheduleSticks: false });
    const { error } = await runScheduledCreate(kit);
    assert.match(String(error), /NÃO pegou/);
    assert.match(String(error), /broadcast id=999 SEGUE AGENDADO/);
    assert.match(String(error), /DESAGENDE À MÃO/);
    assert.doesNotMatch(String(error), /nada será enviado/);
    assert.equal(kit.liveSendAt(), "2026-09-15T10:00:00-03:00");
  });

  it("#14012: PATCH de desagendamento que FALHA -> erro ALTO nomeando o broadcast id", async () => {
    const kit = makeStatefulCreateKit({ patchThrows: true });
    const { error } = await runScheduledCreate(kit);
    assert.match(String(error), /desagendar FALHOU \(HTTP 503\)/);
    assert.match(String(error), /broadcast id=999 pode SEGUIR AGENDADO/);
    assert.match(String(error), /DESAGENDE À MÃO/);
  });

  it("#14012: caminho feliz agendado continua agendando, sem nenhum PATCH", async () => {
    const kit = makeStatefulCreateKit();
    kit.overrides.getBroadcast = async () => ({
      subscriber_filter: [{ all: [{ type: "tag", ids: [42] }] }],
      status: kit.liveSendAt() ? "scheduled" : "draft",
      send_at: kit.liveSendAt(),
    });
    const { spy, error } = await runScheduledCreate(kit);
    assert.equal(error, null);
    assert.equal(kit.patches.length, 0);
    assert.equal(kit.liveSendAt(), "2026-09-15T10:00:00-03:00");
    assert.equal(spy.written[0].state.status, "sent");
  });

  it("#7867 review (PR #7882): releitura NÃO CONFIRMÁVEL (verified:null) + --schedule desagenda e NUNCA marca 'sent' (#16427)", async () => {
    // Regressão do achado do silent-failure-hunter: `verified` tem 3
    // estados (true/false/null), e só `false` lançava antes do fix — `null`
    // (rede falhou na releitura) caía direto no `markSent = scheduleAt !==
    // null`, gravando "sent" sem NENHUMA confirmação de audiência. Com o
    // fix, `markSent` exige `verified === true` estritamente.
    const root = mkTmpRoot();
    const restore = silenceStderr();
    try {
      writePlatformConfig(root, "apoio-mensal");
      process.env.KIT_API_KEY = "fake_key";
      process.argv = [
        "node",
        "publish-monthly-apoiadores-kit.ts",
        "--cycle",
        "2607-08",
        "--schedule",
        "2026-09-15T10:00:00-03:00",
      ];
      mockProcessExit();

      const patches: UpdateBroadcastInput[] = [];
      const spy = makeSpy({
        getBroadcast: async () => {
          throw new Error("ECONNRESET");
        },
        updateBroadcast: async (id, input) => {
          patches.push(input);
          return { id };
        },
      });
      await assert.rejects(main(root, spy.deps), /AUDIÊNCIA NÃO CONFIRMADA.*id=999.*DESAGENDE À MÃO/s);

      assert.deepEqual(patches, [{ send_at: null }], "tenta desagendar");
      assert.equal(spy.written.length, 1);
      assert.equal(
        spy.written[0].state.status,
        "draft_prepared",
        "audiência NÃO CONFIRMADA nunca vira 'sent', mesmo com --schedule e mesmo sem divergência CONFIRMADA",
      );
      assert.equal(spy.written[0].state.kitAudienceVerified, null);
      assert.equal(spy.written[0].state.sentAt, null);
    } finally {
      restore();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

// ── #9473 — regra "1º sábado do mês de envio, 06:00 BRT" por padrão ─────────

describe("#9473 — resolveApoiadoresSendAt", () => {
  const rule = DEFAULT_MONTHLY_SEND_SCHEDULE;
  const before = new Date("2026-10-20T12:00:00Z"); // bem antes de 07/11/2026

  it("sem flags e com folga: agenda pela regra (1º sábado do mês de ENVIO)", () => {
    const r = resolveApoiadoresSendAt({ cycle: "2610-11", scheduleRaw: undefined, draft: false, now: before, rule });
    assert.deepEqual(r, { source: "rule", scheduleAt: "2026-11-07T06:00:00-03:00" });
  });

  it("sem flags e a menos de 24h: cai pra RASCUNHO com aviso (#8205), nunca agenda", () => {
    const r = resolveApoiadoresSendAt({
      cycle: "2610-11",
      scheduleRaw: undefined,
      draft: false,
      now: new Date("2026-11-06T20:00:00Z"),
      rule,
    });
    assert.equal(r.source, "rule_too_late");
    assert.equal(r.scheduleAt, null);
    assert.match(r.warning ?? "", /RASCUNHO/);
  });

  it("--schedule explícito vence a regra (comportamento #7867 inalterado, sem guard de 24h)", () => {
    const r = resolveApoiadoresSendAt({
      cycle: "2610-11",
      scheduleRaw: "2026-11-06T22:00:00-03:00",
      draft: false,
      now: new Date("2026-11-06T20:00:00Z"),
      rule,
    });
    assert.deepEqual(r, { source: "explicit", scheduleAt: "2026-11-06T22:00:00-03:00" });
  });

  it("--draft força rascunho mesmo com a regra disponível", () => {
    const r = resolveApoiadoresSendAt({ cycle: "2610-11", scheduleRaw: undefined, draft: true, now: before, rule });
    assert.deepEqual(r, { source: "draft_flag", scheduleAt: null });
  });

  it("--schedule + --draft juntos lançam (contraditório)", () => {
    assert.throws(
      () => resolveApoiadoresSendAt({ cycle: "2610-11", scheduleRaw: "2026-11-07T06:00:00-03:00", draft: true, now: before, rule }),
      /mutuamente exclusivos/,
    );
  });

  it("--schedule inválido lança", () => {
    assert.throws(
      () => resolveApoiadoresSendAt({ cycle: "2610-11", scheduleRaw: "amanhã", draft: false, now: before, rule }),
      /ISO 8601/,
    );
  });
});

describe("#9473 — main() aplica a regra por padrão", () => {
  afterEach(() => {
    process.exit = originalExit;
    process.argv = originalArgv;
    delete process.env.KIT_API_KEY;
  });

  async function run(argvExtra: string[], now: Date, cycle = "2610-11", spy: Spy = makeSpy({ now: () => now })): Promise<Spy> {
    const root = mkTmpRoot();
    const restore = silenceStderr();
    try {
      writePlatformConfig(root, "apoio-mensal");
      process.env.KIT_API_KEY = "fake_key";
      process.argv = ["node", "publish-monthly-apoiadores-kit.ts", "--cycle", cycle, ...argvExtra];
      mockProcessExit();
      await main(root, spy.deps);
      return spy;
    } finally {
      restore();
      rmSync(root, { recursive: true, force: true });
    }
  }

  it("sem --schedule: send_at = 1º sábado do mês de envio 06:00 BRT, state 'sent'", async () => {
    const spy = await run([], new Date("2026-10-20T12:00:00Z"));
    assert.equal(exitCode, null);
    assert.equal(spy.created.length, 1);
    assert.equal(spy.created[0].send_at, "2026-11-07T06:00:00-03:00");
    assert.equal(spy.written[0].state.status, "sent");
  });

  it("virada de ano: ciclo 2612-01 agenda em 02/01/2027", async () => {
    const spy = await run([], new Date("2026-12-20T12:00:00Z"), "2612-01");
    assert.equal(spy.created[0].send_at, "2027-01-02T06:00:00-03:00");
  });

  it("regra a <24h: cria RASCUNHO (send_at null, draft_prepared), sem abortar", async () => {
    const spy = await run([], new Date("2026-11-06T20:00:00Z"));
    assert.equal(exitCode, null);
    assert.equal(spy.created[0].send_at, null);
    assert.equal(spy.written[0].state.status, "draft_prepared");
  });

  it("--draft: rascunho mesmo com folga", async () => {
    const spy = await run(["--draft"], new Date("2026-10-20T12:00:00Z"));
    assert.equal(spy.created[0].send_at, null);
    assert.equal(spy.written[0].state.status, "draft_prepared");
  });

  it("--schedule + --draft: exit(1), nada renderizado, criado nem gravado", async () => {
    const now = new Date("2026-10-20T12:00:00Z");
    const spy = makeSpy({ now: () => now });
    await assert.rejects(
      run(["--draft", "--schedule", "2026-11-07T06:00:00-03:00"], now, "2610-11", spy),
      /__mocked_exit__/,
    );
    assert.equal(exitCode, 1);
    assert.deepEqual(spy.renderCalls, []);
    assert.equal(spy.created.length, 0);
    assert.equal(spy.written.length, 0);
  });
});

// ── #9485 — monthly_send_schedule inválido não trava --schedule/--draft ─────

describe("#9485 — regra só é resolvida sem --schedule/--draft", () => {
  afterEach(() => {
    process.exit = originalExit;
    process.argv = originalArgv;
    delete process.env.KIT_API_KEY;
  });

  const INVALID_CFG = { kit_apoiadores: { audience_tag: "apoio-mensal" }, monthly_send_schedule: { time_brt: "6:00" } };

  async function runWithInvalidRule(argvExtra: string[], spy: Spy): Promise<void> {
    const root = mkTmpRoot();
    const restore = silenceStderr();
    try {
      writeFileSync(join(root, "platform.config.json"), JSON.stringify(INVALID_CFG), "utf8");
      process.env.KIT_API_KEY = "fake_key";
      process.argv = ["node", "publish-monthly-apoiadores-kit.ts", "--cycle", "2610-11", ...argvExtra];
      mockProcessExit();
      await main(root, spy.deps);
    } finally {
      restore();
      rmSync(root, { recursive: true, force: true });
    }
  }

  const now = new Date("2026-10-20T12:00:00Z");

  it("config inválida + --draft: cria rascunho, sem exit", async () => {
    const spy = makeSpy({ now: () => now });
    await runWithInvalidRule(["--draft"], spy);
    assert.equal(exitCode, null);
    assert.equal(spy.created.length, 1);
    assert.equal(spy.created[0].send_at, null);
  });

  it("config inválida + --schedule: agenda no ISO explícito, sem exit", async () => {
    const spy = makeSpy({ now: () => now });
    await runWithInvalidRule(["--schedule", "2026-11-07T06:00:00-03:00"], spy);
    assert.equal(exitCode, null);
    assert.equal(spy.created.length, 1);
    assert.equal(spy.created[0].send_at, "2026-11-07T06:00:00-03:00");
  });

  it("config inválida SEM flags: continua falhando (exit 1) — a regra é necessária e está quebrada", async () => {
    const spy = makeSpy({ now: () => now });
    await assert.rejects(runWithInvalidRule([], spy), /__mocked_exit__/);
    assert.equal(exitCode, 1);
    assert.equal(spy.created.length, 0);
  });

  it("resolveApoiadoresSendAt: thunk da regra nunca é chamado com --draft/--schedule", () => {
    let calls = 0;
    const rule = () => {
      calls++;
      throw new Error("regra inválida");
    };
    assert.equal(resolveApoiadoresSendAt({ cycle: "2610-11", scheduleRaw: undefined, draft: true, now, rule }).source, "draft_flag");
    assert.equal(
      resolveApoiadoresSendAt({ cycle: "2610-11", scheduleRaw: "2026-11-07T06:00:00-03:00", draft: false, now, rule }).source,
      "explicit",
    );
    assert.equal(calls, 0);
    assert.throws(() => resolveApoiadoresSendAt({ cycle: "2610-11", scheduleRaw: undefined, draft: false, now, rule }), /regra inválida/);
    assert.equal(calls, 1);
  });
});

// ── #11813 — --update: corrigir o broadcast existente sem criar outro ────────

describe("#11813 — helpers puros do --update", () => {
  const baseState: ApoiadoresState = {
    cycle: "2607-08",
    status: "sent",
    preparedAt: "2026-08-01T10:00:00.000Z",
    sentAt: "2030-02-02T09:00:00.000Z",
    htmlPath: "/x/y.html",
    subject: "Assunto",
    segments: [],
    brevoCampaignId: null,
    kitBroadcastId: 555,
    kitAudienceVerified: true,
  };

  it("decideUpdateKitAction: sem kitBroadcastId bloqueia; status 'sent' (agendado) NÃO bloqueia", () => {
    assert.equal(decideUpdateKitAction(null).action, "blocked");
    assert.equal(decideUpdateKitAction({ ...baseState, kitBroadcastId: null }).action, "blocked");
    assert.deepEqual(decideUpdateKitAction(baseState), { action: "update", broadcastId: 555 });
  });

  it("checkLiveBroadcastUpdatable: só draft/scheduled futuro; status ausente recusa", () => {
    const now = new Date("2030-01-01T00:00:00Z");
    assert.equal(checkLiveBroadcastUpdatable({ status: "draft", send_at: null }, 1, now).ok, true);
    assert.equal(checkLiveBroadcastUpdatable({ status: "scheduled", send_at: "2030-02-02T09:00:00Z" }, 1, now).ok, true);
    assert.equal(checkLiveBroadcastUpdatable({ status: "scheduled", send_at: "2029-12-31T09:00:00Z" }, 1, now).ok, false);
    for (const status of ["completed", "sending", "aborted"]) {
      assert.equal(checkLiveBroadcastUpdatable({ status }, 1, now).ok, false, status);
    }
    assert.equal(checkLiveBroadcastUpdatable({}, 1, now).ok, false);
  });

  it("resolveApoiadoresUpdateSendAt: preserva o horário ao vivo por padrão; --schedule/--draft sobrepõem", () => {
    assert.deepEqual(
      resolveApoiadoresUpdateSendAt({ scheduleRaw: undefined, draft: false, liveSendAt: "2030-02-02T09:00:00Z" }),
      { source: "preserve", scheduleAt: "2030-02-02T09:00:00Z" },
    );
    assert.deepEqual(resolveApoiadoresUpdateSendAt({ scheduleRaw: undefined, draft: false, liveSendAt: null }), {
      source: "preserve",
      scheduleAt: null,
    });
    assert.deepEqual(
      resolveApoiadoresUpdateSendAt({ scheduleRaw: undefined, draft: true, liveSendAt: "2030-02-02T09:00:00Z" }),
      { source: "draft_flag", scheduleAt: null },
    );
    assert.equal(
      resolveApoiadoresUpdateSendAt({ scheduleRaw: "2030-03-01T06:00:00-03:00", draft: false, liveSendAt: null }).scheduleAt,
      "2030-03-01T06:00:00-03:00",
    );
    assert.throws(() => resolveApoiadoresUpdateSendAt({ scheduleRaw: "x", draft: true, liveSendAt: null }), /mutuamente/);
    assert.throws(() => resolveApoiadoresUpdateSendAt({ scheduleRaw: "não-data", draft: false, liveSendAt: null }), /ISO/);
  });

  it("sameInstant: compara instante, não string (o Kit normaliza para UTC)", () => {
    assert.equal(sameInstant("2030-02-02T06:00:00-03:00", "2030-02-02T09:00:00.000Z"), true);
    assert.equal(sameInstant(null, null), true);
    assert.equal(sameInstant(null, "2030-02-02T09:00:00Z"), false);
    assert.equal(sameInstant("2030-02-02T09:00:00Z", "2030-02-02T09:01:00Z"), false);
  });

  it("verifyUpdatedContent: igual -> true; divergente -> false; campos ausentes -> null", () => {
    const exp = { subject: "S", html: "<p>x</p>" };
    assert.equal(verifyUpdatedContent({ subject: "S", content: "<p>x</p>" }, exp).verified, true);
    assert.equal(verifyUpdatedContent({ subject: "S", content: "<p>y</p>" }, exp).verified, false);
    assert.equal(verifyUpdatedContent({ subject: "T" }, exp).verified, false);
    assert.equal(verifyUpdatedContent({}, exp).verified, null);
  });
});

/**
 * Kit falso com um broadcast vivo. `zeroSendAtOnContentPatch` reproduz a
 * armadilha 4 de `kit-client.ts` (#8208): PATCH de conteúdo zera o `send_at`
 * mesmo quando o corpo o traz; um PATCH só de `send_at` pega.
 */
function makeFakeKit(
  initial: RereadBroadcast,
  opts: {
    zeroSendAtOnContentPatch?: boolean;
    sendAtNeverSticks?: boolean;
    filterOverride?: unknown;
    /** A releitura ANTES do update (1ª chamada a getBroadcast) lança. */
    initialReadThrows?: boolean;
    /** O PATCH lança sem alterar nada no Kit (rede/4xx). */
    patchThrows?: boolean;
    /** Toda releitura DEPOIS do 1º PATCH lança. */
    rereadThrowsAfterPatch?: boolean;
    /**
     * #14212: depois de cada PATCH, o Kit devolve este `status` (ou nenhum,
     * com `null`) em vez de derivar scheduled/draft do send_at.
     */
    statusAfterPatch?: string | null;
  } = {},
) {
  const live: RereadBroadcast = { ...initial };
  const patches: { id: number; input: UpdateBroadcastInput }[] = [];
  let reads = 0;
  const overrides: Partial<ApoiadoresKitDeps> = {
    getBroadcast: async () => {
      reads++;
      if (opts.initialReadThrows && reads === 1) throw new Error("Kit 503 na releitura inicial");
      if (opts.rereadThrowsAfterPatch && patches.length > 0) throw new Error("Kit 502 na releitura");
      return { ...live };
    },
    updateBroadcast: async (id, input) => {
      patches.push({ id, input });
      if (opts.patchThrows) throw new Error("Kit 422 no PATCH");
      if (input.subject !== undefined) live.subject = input.subject;
      if (input.content !== undefined) live.content = input.content;
      if (input.subscriber_filter !== undefined) {
        live.subscriber_filter = opts.filterOverride !== undefined ? opts.filterOverride : input.subscriber_filter;
      }
      if ("send_at" in input) {
        const isContentPatch = input.content !== undefined;
        if (opts.sendAtNeverSticks && input.send_at !== null) live.send_at = null;
        else if (isContentPatch && opts.zeroSendAtOnContentPatch) live.send_at = null;
        else live.send_at = input.send_at ?? null;
        live.status = live.send_at ? "scheduled" : "draft";
      }
      if (opts.statusAfterPatch !== undefined) {
        if (opts.statusAfterPatch === null) delete live.status;
        else live.status = opts.statusAfterPatch;
      }
      return { id };
    },
  };
  return { live, patches, overrides };
}

const SCHEDULED_STATE: ApoiadoresState = {
  cycle: "2607-08",
  status: "sent",
  preparedAt: "2026-08-01T10:00:00.000Z",
  sentAt: "2030-02-02T09:00:00.000Z",
  htmlPath: "/x/y.html",
  subject: "Assunto velho",
  segments: [],
  brevoCampaignId: null,
  kitBroadcastId: 555,
  kitAudienceVerified: true,
};

const LIVE_SCHEDULED: RereadBroadcast = {
  status: "scheduled",
  send_at: "2030-02-02T09:00:00.000Z",
  subject: "Assunto velho",
  content: "<html>com boxes</html>",
  subscriber_filter: [{ all: [{ type: "tag", ids: [42] }] }],
};

describe("#11813 — main() --update", () => {
  afterEach(() => {
    process.exit = originalExit;
    process.argv = originalArgv;
    delete process.env.KIT_API_KEY;
  });

  async function runUpdate(
    extraArgs: string[],
    existing: ApoiadoresState | null,
    kit: ReturnType<typeof makeFakeKit>,
  ): Promise<{ spy: Spy; error: unknown }> {
    const root = mkTmpRoot();
    const restore = silenceStderr();
    try {
      writePlatformConfig(root, "apoio-mensal");
      process.env.KIT_API_KEY = "fake_key";
      process.argv = ["node", "publish-monthly-apoiadores-kit.ts", "--cycle", "2607-08", "--update", ...extraArgs];
      mockProcessExit();
      const spy = makeSpy(kit.overrides, existing);
      let error: unknown = null;
      try {
        await main(root, spy.deps);
      } catch (e) {
        error = e;
      }
      return { spy, error };
    } finally {
      restore();
      rmSync(root, { recursive: true, force: true });
    }
  }

  it("regressão: corrige o broadcast AGENDADO registrado, sem criar outro, preservando o horário", async () => {
    const kit = makeFakeKit(LIVE_SCHEDULED);
    const { spy, error } = await runUpdate([], SCHEDULED_STATE, kit);
    assert.equal(error, null);
    assert.equal(exitCode, null);
    assert.equal(spy.created.length, 0, "--update NUNCA cria um 2º broadcast (era o bug do --force)");
    assert.equal(kit.patches.length, 1);
    assert.equal(kit.patches[0].id, 555);
    assert.equal(kit.patches[0].input.content, FAKE_RENDERED.html);
    assert.equal(kit.patches[0].input.send_at, "2030-02-02T09:00:00.000Z", "send_at sempre explícito no PATCH");
    assert.deepEqual(kit.patches[0].input.subscriber_filter, [{ all: [{ type: "tag", ids: [42] }] }]);
    assert.equal(kit.patches[0].input.public, false);
    assert.equal(kit.live.send_at, "2030-02-02T09:00:00.000Z");
    assert.equal(spy.written.length, 1);
    assert.equal(spy.written[0].state.kitBroadcastId, 555);
    assert.equal(spy.written[0].state.status, "sent");
    assert.equal(spy.written[0].state.sentAt, "2030-02-02T09:00:00.000Z");
    assert.equal(spy.written[0].state.kitAudienceVerified, true);
  });

  it("PATCH que zera o send_at (#8208): reaplica o horário e confirma por releitura", async () => {
    const kit = makeFakeKit(LIVE_SCHEDULED, { zeroSendAtOnContentPatch: true });
    const { spy, error } = await runUpdate([], SCHEDULED_STATE, kit);
    assert.equal(error, null);
    assert.equal(kit.patches.length, 2);
    assert.deepEqual(kit.patches[1].input, { send_at: "2030-02-02T09:00:00.000Z" });
    assert.equal(kit.live.send_at, "2030-02-02T09:00:00.000Z");
    assert.equal(spy.written[0].state.status, "sent");
  });

  it("send_at que não pega nem depois da correção: lança e o state sai de 'sent'", async () => {
    const kit = makeFakeKit(LIVE_SCHEDULED, { sendAtNeverSticks: true });
    const { spy, error } = await runUpdate([], SCHEDULED_STATE, kit);
    assert.match(String(error), /send_at continua/);
    assert.equal(spy.created.length, 0);
    assert.equal(spy.written.length, 1);
    assert.equal(spy.written[0].state.status, "draft_prepared");
    assert.equal(spy.written[0].state.kitBroadcastId, 555);
  });

  it("filtro relido DIVERGENTE num agendado: desagenda, grava kitAudienceVerified:false e lança", async () => {
    const kit = makeFakeKit(LIVE_SCHEDULED, { filterOverride: [] });
    const { spy, error } = await runUpdate([], SCHEDULED_STATE, kit);
    assert.match(String(error), /DIVERGENTE/);
    assert.match(String(error), /DESAGENDADO/);
    assert.deepEqual(kit.patches.at(-1)?.input, { send_at: null });
    assert.equal(kit.live.send_at, null);
    assert.equal(spy.written[0].state.kitAudienceVerified, false);
    assert.equal(spy.written[0].state.status, "draft_prepared");
  });

  it("broadcast já ENVIADO (completed): exit 2, nenhum PATCH, state intocado", async () => {
    const kit = makeFakeKit({ ...LIVE_SCHEDULED, status: "completed" });
    const { spy, error } = await runUpdate([], SCHEDULED_STATE, kit);
    assert.match(String(error), /__mocked_exit__/);
    assert.equal(exitCode, 2);
    assert.equal(kit.patches.length, 0);
    assert.equal(spy.written.length, 0);
    assert.equal(spy.created.length, 0);
  });

  it("releitura PRÉ-update falhando: exit 2, nenhum PATCH, state intocado", async () => {
    const kit = makeFakeKit(LIVE_SCHEDULED, { initialReadThrows: true });
    const { spy, error } = await runUpdate([], SCHEDULED_STATE, kit);
    assert.match(String(error), /__mocked_exit__/);
    assert.equal(exitCode, 2);
    assert.equal(kit.patches.length, 0);
    assert.equal(spy.written.length, 0);
    assert.equal(spy.created.length, 0);
  });

  it("PATCH lançando erro: lança e PRESERVA o state anterior (não rebaixa 'sent' a rascunho)", async () => {
    const kit = makeFakeKit(LIVE_SCHEDULED, { patchThrows: true });
    const { spy, error } = await runUpdate([], SCHEDULED_STATE, kit);
    assert.match(String(error), /PATCH \/broadcasts\/555 falhou/);
    assert.match(String(error), /Kit 422 no PATCH/);
    assert.equal(exitCode, null);
    assert.equal(kit.patches.length, 1);
    assert.equal(kit.live.send_at, "2030-02-02T09:00:00.000Z", "o Kit falso não mudou nada");
    assert.equal(spy.written.length, 0, "PATCH recusado não regrava o state");
    assert.equal(spy.created.length, 0);
  });

  it("releitura pós-PATCH falhando: lança e grava draft_prepared (horário/audiência não conferidos)", async () => {
    const kit = makeFakeKit(LIVE_SCHEDULED, { rereadThrowsAfterPatch: true });
    const { spy, error } = await runUpdate([], SCHEDULED_STATE, kit);
    assert.match(String(error), /o PATCH foi aceito, mas a releitura falhou/);
    assert.match(String(error), /Kit 502 na releitura/);
    assert.equal(exitCode, null);
    // #16427: audiência não confirmada com envio na fila → tenta desagendar, e
    // sem releitura o erro traz o id e pede a ação manual.
    assert.equal(kit.patches.length, 2);
    assert.deepEqual(kit.patches[1].input, { send_at: null });
    assert.match(String(error), /id=555.*DESAGENDE À MÃO/);
    assert.equal(spy.created.length, 0);
    assert.equal(spy.written.length, 1);
    assert.equal(spy.written[0].state.status, "draft_prepared");
    assert.equal(spy.written[0].state.kitBroadcastId, 555);
    assert.equal(spy.written[0].state.kitAudienceVerified, null);
  });

  it("agendado com send_at já no passado: exit 2, nenhum PATCH", async () => {
    const kit = makeFakeKit({ ...LIVE_SCHEDULED, send_at: "2029-12-31T09:00:00.000Z" });
    await runUpdate([], SCHEDULED_STATE, kit);
    assert.equal(exitCode, 2);
    assert.equal(kit.patches.length, 0);
  });

  it("sem kitBroadcastId no state: exit 2 antes do render, sem criar nem atualizar", async () => {
    const kit = makeFakeKit(LIVE_SCHEDULED);
    const { spy } = await runUpdate([], { ...SCHEDULED_STATE, kitBroadcastId: null }, kit);
    assert.equal(exitCode, 2);
    assert.deepEqual(spy.renderCalls, []);
    assert.equal(kit.patches.length, 0);
    assert.equal(spy.created.length, 0);
  });

  it("--update + --force: exit 1 (contraditório), nada tocado", async () => {
    const kit = makeFakeKit(LIVE_SCHEDULED);
    const { spy } = await runUpdate(["--force"], SCHEDULED_STATE, kit);
    assert.equal(exitCode, 1);
    assert.equal(kit.patches.length, 0);
    assert.equal(spy.created.length, 0);
    assert.equal(spy.written.length, 0);
  });

  it("--update --draft: desagenda (send_at null) e grava draft_prepared", async () => {
    const kit = makeFakeKit(LIVE_SCHEDULED);
    const { spy, error } = await runUpdate(["--draft"], SCHEDULED_STATE, kit);
    assert.equal(error, null);
    assert.equal(kit.patches[0].input.send_at, null);
    assert.equal(kit.live.send_at, null);
    assert.equal(spy.written[0].state.status, "draft_prepared");
  });

  it("--update --schedule: troca o horário pelo explícito", async () => {
    const kit = makeFakeKit({ ...LIVE_SCHEDULED, status: "draft", send_at: null });
    const { spy, error } = await runUpdate(["--schedule", "2030-03-01T06:00:00-03:00"], SCHEDULED_STATE, kit);
    assert.equal(error, null);
    assert.equal(kit.patches[0].input.send_at, "2030-03-01T06:00:00-03:00");
    assert.equal(spy.written[0].state.status, "sent");
    assert.equal(spy.written[0].state.sentAt, "2030-03-01T06:00:00-03:00");
  });

  // #14212: o --update gravava `sent` conferindo só audiência e horário; o
  // caminho de criação já exigia o status relido desde o #12739.
  it("regressão #14212: releitura 'draft' com send_at certo NÃO grava 'sent' e falha", async () => {
    const kit = makeFakeKit(
      { ...LIVE_SCHEDULED, status: "draft", send_at: null },
      { statusAfterPatch: "draft" },
    );
    const { spy, error } = await runUpdate(["--schedule", "2030-03-01T06:00:00-03:00"], SCHEDULED_STATE, kit);
    assert.match(String(error), /NÃO confere/);
    assert.match(String(error), /status "draft"/, "o erro nomeia o status observado");
    assert.equal(kit.live.send_at, "2030-03-01T06:00:00-03:00", "horário relido igual ao pedido");
    assert.equal(spy.created.length, 0);
    assert.equal(spy.written.length, 1);
    assert.equal(spy.written[0].state.status, "draft_prepared");
    assert.equal(spy.written[0].state.kitBroadcastId, 555);
  });

  it("regressão #14212: releitura SEM o campo status também não grava 'sent'", async () => {
    const kit = makeFakeKit(LIVE_SCHEDULED, { statusAfterPatch: null });
    const { spy, error } = await runUpdate([], SCHEDULED_STATE, kit);
    assert.match(String(error), /status desconhecido/);
    assert.equal(spy.written[0].state.status, "draft_prepared");
  });

  it("#14212: a conferência usa a releitura FINAL, depois do resgate do send_at", async () => {
    // 1º PATCH zera o send_at e deixa 'draft'; o resgate reagenda e o Kit
    // passa a devolver 'scheduled' — a releitura final confirma.
    const kit = makeFakeKit(LIVE_SCHEDULED, { zeroSendAtOnContentPatch: true });
    const { spy, error } = await runUpdate([], SCHEDULED_STATE, kit);
    assert.equal(error, null);
    assert.equal(kit.patches.length, 2);
    assert.equal(spy.written[0].state.status, "sent");
  });

  it("#17412: PATCH recusado por texto corrompido não deixa estado incerto nem grava state", async () => {
    const kit = makeFakeKit(LIVE_SCHEDULED);
    kit.overrides.updateBroadcast = async () => {
      throw new KitCorruptedTextError("content", "x");
    };
    const { spy, error } = await runUpdate([], SCHEDULED_STATE, kit);
    assert.match(String(error), /exit/i);
    assert.equal(exitCode, 2);
    assert.equal(spy.written.length, 0);
  });

  it("--update --dry-run: não lê state nem toca o Kit", async () => {
    const kit = makeFakeKit(LIVE_SCHEDULED);
    const { spy, error } = await runUpdate(["--dry-run"], SCHEDULED_STATE, kit);
    assert.equal(error, null);
    assert.equal(kit.patches.length, 0);
    assert.equal(spy.written.length, 0);
    assert.equal(spy.created.length, 0);
  });
});
