import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  isGhPrCreateCommand,
  containsShellWrappedGhPrCreate,
  isRuntimeArtifactPath,
  isFixturePath,
  parseNameStatus,
  parseAddedLinesByFile,
  findDangerousDiffContent,
  buildDenyMessage,
  EMAIL_RE,
  isAllowlistedEmailLine,
  isEmailLineFullyExempt,
  extractEmailsSet,
  readBaseEmailSet,
  buildBaseEmailsByFile,
  extractStructurallyExemptEmails,
  addStructuralExemptions,
  STRUCTURAL_EMAIL_EXEMPTIONS,
  resolveRepoRootCandidates,
  resolveGitRoot,
  cdTargetFromCommand,
} from "../.claude/hooks/block-pr-create-pii-runtime-artifacts.mjs";

// #6753: guard mecânico contra `gh pr create` quando a branch carrega
// artefato de runtime versionado ou PII de assinante fora de fixture.
// Reconstitui o caso real (`scripts/_tmp_engagement_backup3/b29f6620_p1.json`,
// conteúdo SINTÉTICO — nunca PII real na fixture, conforme pedido no corpo
// da issue) e trava as duas direções: branch perigosa recusa, branch limpa
// passa.

describe("isGhPrCreateCommand (#6753)", () => {
  it("detecta 'gh pr create' standalone e com flags", () => {
    assert.equal(isGhPrCreateCommand("gh pr create --title x --body y"), true);
  });

  it("detecta em comando encadeado", () => {
    assert.equal(isGhPrCreateCommand("git push && gh pr create --title x"), true);
  });

  it("não detecta 'gh pr view'/'gh pr comment'/'gh pr merge'", () => {
    assert.equal(isGhPrCreateCommand("gh pr view 123"), false);
    assert.equal(isGhPrCreateCommand("gh pr comment 123 --body hi"), false);
    assert.equal(isGhPrCreateCommand("gh pr merge 123"), false);
  });

  it("não casa citação de 'gh pr create' dentro de uma string entre aspas", () => {
    assert.equal(isGhPrCreateCommand('echo "rodar gh pr create depois"'), false);
  });

  it("comando ausente/não-string → false (fail-open)", () => {
    assert.equal(isGhPrCreateCommand(undefined), false);
    assert.equal(isGhPrCreateCommand(null), false);
  });

  // Fleet review pós-PR #6776, finding 1: `stripQuotedSpans` removia o
  // argumento de `bash -c "..."`/`sh -c "..."`, deixando um `gh pr create`
  // REAL (não uma citação) passar despercebido.
  it("#6776-finding-1: detecta gh pr create embrulhado em bash -c/sh -c/zsh -c", () => {
    assert.equal(isGhPrCreateCommand('bash -c "gh pr create --title x --body y"'), true);
    assert.equal(isGhPrCreateCommand("sh -c 'gh pr create --title x'"), true);
    assert.equal(isGhPrCreateCommand('zsh -c "gh pr create --title x"'), true);
    assert.equal(isGhPrCreateCommand('bash --command="gh pr create --title x"'), true);
  });

  it("#6776-finding-1: citação pura (sem interpretador -c) continua não-detectada", () => {
    assert.equal(isGhPrCreateCommand('echo "gh pr create seria bloqueado aqui"'), false);
  });
});

describe("containsShellWrappedGhPrCreate (#6776 finding 1)", () => {
  it("true só quando HÁ interpretador -c/--command E gh pr create dentro", () => {
    assert.equal(containsShellWrappedGhPrCreate('bash -c "gh pr create --title x"'), true);
    assert.equal(containsShellWrappedGhPrCreate('bash -c "echo hi"'), false);
    assert.equal(containsShellWrappedGhPrCreate("gh pr create --title x"), false);
  });
});

describe("isRuntimeArtifactPath (#6753)", () => {
  it("detecta o path exato do incidente real", () => {
    assert.equal(
      isRuntimeArtifactPath("scripts/_tmp_engagement_backup3/b29f6620_p1.json"),
      true,
    );
  });

  it("detecta qualquer path sob data/", () => {
    assert.equal(isRuntimeArtifactPath("data/editions/260829/foo.json"), true);
  });

  it("detecta padrões de dump/cache/tmp", () => {
    assert.equal(isRuntimeArtifactPath("scripts/subscriber-dump.json"), true);
    assert.equal(isRuntimeArtifactPath("foo/.cache/bar.json"), true);
    assert.equal(isRuntimeArtifactPath("foo/bar.tmp"), true);
  });

  it("NÃO acusa path normal de código-fonte", () => {
    assert.equal(isRuntimeArtifactPath("scripts/lib/clarice-db.ts"), false);
    assert.equal(isRuntimeArtifactPath("test/block-staleness.test.ts"), false);
    assert.equal(isRuntimeArtifactPath("docs/installation.md"), false);
  });

  // Fleet review pós-PR #6776, finding 2: o padrão anterior de "dump" era
  // substring livre e colidia com um arquivo real do repo.
  it("#6776-finding-2: NÃO acusa scripts/dump-worker-logs.ts (arquivo real do repo, 'dump' é prefixo)", () => {
    assert.equal(isRuntimeArtifactPath("scripts/dump-worker-logs.ts"), false);
  });

  it("#6776-finding-2: ainda acusa 'dump' como sufixo de arquivo ou diretório inteiro", () => {
    assert.equal(isRuntimeArtifactPath("scripts/engagement-dump.json"), true);
    assert.equal(isRuntimeArtifactPath("scripts/engagement_dump.json"), true);
    assert.equal(isRuntimeArtifactPath("scripts/dump/data.json"), true);
    assert.equal(isRuntimeArtifactPath("dump.json"), true);
  });

  // Fleet review pós-PR #6776, finding 3: a forma DIRETÓRIO de "-backup"
  // já era coberta; faltava a forma ARQUIVO bare (sem diretório dedicado).
  it("#6776-finding-3: acusa arquivo bare *-backup.ext / *_backups.ext (sem diretório dedicado)", () => {
    assert.equal(isRuntimeArtifactPath("scripts/subscribers-backup.json"), true);
    assert.equal(isRuntimeArtifactPath("scripts/subscribers_backups.csv"), true);
  });

  it("#6776-finding-3: NÃO acusa arquivo cujo nome só começa com 'backup-' (prefixo, não sufixo)", () => {
    assert.equal(isRuntimeArtifactPath("scripts/lib/backup-strategy.ts"), false);
  });

  // #6971 — Direção 3 ("parar de usar o checkout como área de rascunho entre
  // sessões"): estes são os nomes de arquivo REAIS achados soltos na raiz do
  // checkout compartilhado no `git status` da rodada 01-02/09/2026, mais o
  // nome exato do arquivo do incidente de origem da issue. Não bloqueiam a
  // ESCRITA (nenhum hook cobre isso — ver docblock do #6971 em
  // block-unsafe-shared-checkout-ops.mjs), mas barram que virem parte da PR.
  it("#6971: acusa arquivo bare *_tmp.ext (sufixo — forma que o prefixo _tmp_ não cobria)", () => {
    assert.equal(isRuntimeArtifactPath("all_issues_tmp.json"), true);
    assert.equal(isRuntimeArtifactPath("rest_issues_tmp.json"), true);
  });

  it("#6971: acusa scratch-*.ext solto na raiz (scratch-drift.ts, achado ao vivo)", () => {
    assert.equal(isRuntimeArtifactPath("scratch-drift.ts"), true);
    assert.equal(isRuntimeArtifactPath("scratch_notes.md"), true);
  });

  it("#6971: acusa .prNNNN-review.md — nome exato do arquivo apagado no incidente de origem", () => {
    assert.equal(isRuntimeArtifactPath(".pr6950-review.md"), true);
    assert.equal(isRuntimeArtifactPath(".pr123-review.md"), true);
  });

  it("#6971: acusa _prbody*/_commitmsg* — corpo de PR/commit rascunhado em arquivo solto", () => {
    assert.equal(isRuntimeArtifactPath("_prbody.md"), true);
    assert.equal(isRuntimeArtifactPath("_commitmsg.txt"), true);
  });

  it("#6971: NÃO acusa arquivo de código-fonte real cujo nome só contém 'scratch'/'tmp' como parte de outra palavra", () => {
    assert.equal(isRuntimeArtifactPath("scripts/lib/scratchpad-cleanup.ts"), false); // "scratch" sem -/_/. logo depois
    assert.equal(isRuntimeArtifactPath("scripts/lib/tmpdir-helper.ts"), false); // "tmp" sem "_" antes / "." logo depois
  });
});

describe("isFixturePath (#6753)", () => {
  it("reconhece test/**, *.test.ts, fixtures/, __fixtures__/", () => {
    assert.equal(isFixturePath("test/block-staleness.test.ts"), true);
    assert.equal(isFixturePath("scripts/lib/foo.test.ts"), true);
    assert.equal(isFixturePath("scripts/fixtures/emails.json"), true);
    assert.equal(isFixturePath("scripts/__fixtures__/emails.json"), true);
  });

  it("NÃO trata scripts/lib comum como fixture", () => {
    assert.equal(isFixturePath("scripts/lib/clarice-db.ts"), false);
    assert.equal(isFixturePath("platform.config.json"), false);
  });
});

describe("EMAIL_RE (#6753)", () => {
  it("detecta e-mail simples", () => {
    assert.equal(EMAIL_RE.test("contato: fulano@example.com"), true);
  });
  it("não detecta texto sem e-mail", () => {
    assert.equal(EMAIL_RE.test("nenhum email aqui"), false);
  });
});

describe("parseNameStatus (#6753)", () => {
  it("parseia added/modified/deleted", () => {
    const raw = "A\tscripts/_tmp_x/y.json\nM\tscripts/lib/foo.ts\nD\tscripts/old.ts\n";
    assert.deepEqual(parseNameStatus(raw), [
      { status: "A", path: "scripts/_tmp_x/y.json" },
      { status: "M", path: "scripts/lib/foo.ts" },
      { status: "D", path: "scripts/old.ts" },
    ]);
  });

  it("resolve rename pro path de DESTINO", () => {
    const raw = "R100\told/path.ts\tnew/path.ts\n";
    assert.deepEqual(parseNameStatus(raw), [{ status: "R100", path: "new/path.ts" }]);
  });

  it("texto vazio → []", () => {
    assert.deepEqual(parseNameStatus(""), []);
  });
});

describe("parseAddedLinesByFile (#6753)", () => {
  it("extrai só linhas + (sem o marcador +++) por arquivo", () => {
    const diff = [
      "diff --git a/foo.txt b/foo.txt",
      "index 000..111 100644",
      "--- a/foo.txt",
      "+++ b/foo.txt",
      "@@ -0,0 +1,2 @@",
      "+linha nova 1",
      "+linha nova 2",
    ].join("\n");
    const byFile = parseAddedLinesByFile(diff);
    assert.deepEqual(byFile.get("foo.txt"), ["linha nova 1", "linha nova 2"]);
  });

  it("arquivo novo criado do zero (--- /dev/null) tem todas as linhas como adicionadas", () => {
    const diff = [
      "diff --git a/dump.json b/dump.json",
      "new file mode 100644",
      "index 000..111",
      "--- /dev/null",
      "+++ b/dump.json",
      "@@ -0,0 +1,3 @@",
      "+{",
      '+  "email": "assinante.real@exemplo.com"',
      "+}",
    ].join("\n");
    const byFile = parseAddedLinesByFile(diff);
    assert.equal(byFile.get("dump.json").length, 3);
  });

  it("múltiplos arquivos no mesmo diff são segregados corretamente", () => {
    const diff = [
      "diff --git a/a.txt b/a.txt",
      "--- a/a.txt",
      "+++ b/a.txt",
      "@@ -1 +1 @@",
      "+conteudo A",
      "diff --git a/b.txt b/b.txt",
      "--- a/b.txt",
      "+++ b/b.txt",
      "@@ -1 +1 @@",
      "+conteudo B",
    ].join("\n");
    const byFile = parseAddedLinesByFile(diff);
    assert.deepEqual(byFile.get("a.txt"), ["conteudo A"]);
    assert.deepEqual(byFile.get("b.txt"), ["conteudo B"]);
  });
});

describe("findDangerousDiffContent (#6753) — reconstitui o incidente real", () => {
  it("branch com artefato de runtime tracked (status A) → finding runtime-artifact", () => {
    const nameStatus = [{ status: "A", path: "scripts/_tmp_engagement_backup3/b29f6620_p1.json" }];
    const addedLines = new Map([
      [
        "scripts/_tmp_engagement_backup3/b29f6620_p1.json",
        ['{ "email": "sintetico.fixture@exemplo-teste.invalid" }'],
      ],
    ]);
    const findings = findDangerousDiffContent(nameStatus, addedLines);
    const kinds = findings.map((f) => f.kind);
    assert.ok(kinds.includes("runtime-artifact"));
    assert.ok(kinds.includes("pii-email"));
  });

  it("branch LIMPA (só código normal, sem artefato/PII) → nenhum finding", () => {
    const nameStatus = [{ status: "M", path: "scripts/lib/brevo-diaria-store.ts" }];
    const addedLines = new Map([
      ["scripts/lib/brevo-diaria-store.ts", ["export function foo() { return 1; }"]],
    ]);
    assert.deepEqual(findDangerousDiffContent(nameStatus, addedLines), []);
  });

  it("e-mail adicionado em arquivo de FIXTURE declarado → não acusa", () => {
    const nameStatus = [{ status: "A", path: "test/fixtures/emails.json" }];
    const addedLines = new Map([
      ["test/fixtures/emails.json", ['{ "email": "fulano@example.com" }']],
    ]);
    assert.deepEqual(findDangerousDiffContent(nameStatus, addedLines), []);
  });

  it("e-mail adicionado em test/**.test.ts → não acusa", () => {
    const nameStatus = [{ status: "M", path: "test/some.test.ts" }];
    const addedLines = new Map([
      ["test/some.test.ts", ['assert.equal(x, "foo@bar.com");']],
    ]);
    assert.deepEqual(findDangerousDiffContent(nameStatus, addedLines), []);
  });

  it("modificação de arquivo já existente que JÁ TINHA e-mails, mas a linha ADICIONADA não introduz nenhum → não acusa", () => {
    // Simula platform.config.json: o arquivo tem dezenas de e-mails
    // pré-existentes, mas esta PR só adiciona uma linha sem e-mail.
    const nameStatus = [{ status: "M", path: "platform.config.json" }];
    const addedLines = new Map([["platform.config.json", ['"newsletter": "beehiiv"']]]);
    assert.deepEqual(findDangerousDiffContent(nameStatus, addedLines), []);
  });

  it("modificação que ADICIONA uma linha com e-mail novo fora de fixture → acusa", () => {
    const nameStatus = [{ status: "M", path: "scripts/lib/editor-copy.ts" }];
    const addedLines = new Map([
      ["scripts/lib/editor-copy.ts", ['export const NOTIFY = "novo.assinante@exemplo.com";']],
    ]);
    const findings = findDangerousDiffContent(nameStatus, addedLines);
    assert.equal(findings.length, 1);
    assert.equal(findings[0].kind, "pii-email");
  });

  it("arquivo deletado (status D) nunca gera finding de runtime-artifact mesmo com path suspeito", () => {
    const nameStatus = [{ status: "D", path: "scripts/_tmp_old/x.json" }];
    assert.deepEqual(findDangerousDiffContent(nameStatus, new Map()), []);
  });
});

describe("buildDenyMessage (#6753)", () => {
  it("nunca imprime o e-mail em si — só path + contagem", () => {
    const msg = buildDenyMessage([
      { path: "a.json", kind: "pii-email", detail: "1 linha(s) adicionada(s) com padrão de e-mail" },
    ]);
    assert.ok(msg.includes("a.json"));
    assert.ok(!msg.includes("@"));
  });

  it("lista múltiplos findings", () => {
    const msg = buildDenyMessage([
      { path: "a.json", kind: "runtime-artifact", detail: "d1" },
      { path: "b.json", kind: "pii-email", detail: "d2" },
    ]);
    assert.ok(msg.includes("a.json"));
    assert.ok(msg.includes("b.json"));
  });
});

// ─── #7217: allowlist de placeholder / domínio reservado ───────────────────
//
// Achado ao vivo (#7101/#7102/#7103, 02/09/2026): `seu@email.com` é o
// `placeholder=` do campo de e-mail do formulário de inscrição, embutido no
// HTML de TODA página de hub gerada. Como esses arquivos são gerados,
// qualquer regen desloca linhas e faz o placeholder contar como "linha
// adicionada" — o guard barrava a PR inteira por uma string que já estava em
// master. Não era falso positivo pontual: era bloqueio PERMANENTE de toda PR
// de regen de hub.
//
// A allowlist é de LITERAIS (mais domínios reservados por RFC 2606), nunca de
// path nem de padrão — os testes abaixo travam justamente que um e-mail real
// continua sendo pego, inclusive na mesma linha de um permitido.

describe("isAllowlistedEmailLine (#7217)", () => {
  it("linha só com o placeholder do formulário -> permitida", () => {
    const line = '  <input type="email" name="email" placeholder="seu@email.com" aria-label="E-mail">';
    assert.equal(isAllowlistedEmailLine(line), true);
  });

  it("REGRESSÃO: e-mail REAL na MESMA linha do placeholder -> continua barrada", () => {
    // O caso que decide se a allowlist enfraquece o guard ou não.
    const line = '<input placeholder="seu@email.com"> <!-- contato: fulano.real@gmail.com -->';
    assert.equal(isAllowlistedEmailLine(line), false);
  });

  it("REGRESSÃO: domínio reservado (.invalid/.test/example.com) NÃO é dispensado", () => {
    // A 1ª versão desta allowlist dispensava domínio reservado por RFC 2606
    // e derrubou o teste de reconstituição do incidente (#6753), cuja
    // fixture usa `@exemplo-teste.invalid` pra não versionar PII real: o
    // guard PRECISA continuar acusando ali, porque no incidente verdadeiro
    // aqueles endereços eram reais. Regra por domínio cegaria o guard pro
    // próprio formato que ele existe pra pegar.
    assert.equal(isAllowlistedEmailLine("sintetico.fixture@exemplo-teste.invalid"), false);
    assert.equal(isAllowlistedEmailLine("const exemplo = 'qualquer.coisa@example.com';"), false);
    assert.equal(isAllowlistedEmailLine("y@bar.test"), false);
  });

  it("e-mail em domínio REAL não entra, mesmo parecendo de teste", () => {
    // Endereço "de teste" em domínio real é PII em potencial — o caminho
    // certo pra isso é path de fixture (`isFixturePath`), não a allowlist.
    assert.equal(isAllowlistedEmailLine("teste123@gmail.com"), false);
    assert.equal(isAllowlistedEmailLine("qa@diar.ia.br"), false);
  });

  it("linha sem e-mail nenhum -> permitida (não é o caso de uso, mas não pode lançar)", () => {
    assert.equal(isAllowlistedEmailLine("const x = 1;"), true);
    assert.equal(isAllowlistedEmailLine(""), true);
  });

  it("entrada não-string nunca lança", () => {
    assert.equal(isAllowlistedEmailLine(undefined), false);
    assert.equal(isAllowlistedEmailLine(null), false);
  });
});

describe("findDangerousDiffContent com allowlist (#7217)", () => {
  it("REGRESSÃO do caso real: hub gerado com só o placeholder NÃO gera finding", () => {
    const nameStatus = [{ status: "M", path: "workers/arquivo/src/hubs/anthropic-claude.generated.ts" }];
    const addedLines = new Map([
      [
        "workers/arquivo/src/hubs/anthropic-claude.generated.ts",
        ['  <label class=\\"cta-field\\"><input type=\\"email\\" placeholder=\\"seu@email.com\\" ...>'],
      ],
    ]);
    assert.deepEqual(findDangerousDiffContent(nameStatus, addedLines), []);
  });

  it("o mesmo arquivo com e-mail REAL continua gerando finding pii-email", () => {
    const nameStatus = [{ status: "M", path: "workers/arquivo/src/hubs/anthropic-claude.generated.ts" }];
    const addedLines = new Map([
      [
        "workers/arquivo/src/hubs/anthropic-claude.generated.ts",
        ['placeholder=\\"seu@email.com\\"', 'const assinante = "pessoa.real@gmail.com";'],
      ],
    ]);
    const findings = findDangerousDiffContent(nameStatus, addedLines);
    assert.equal(findings.length, 1);
    assert.equal(findings[0].kind, "pii-email");
    // Conta 1 linha, não 2 — a do placeholder foi dispensada.
    assert.match(findings[0].detail, /^1 linha/);
  });
});

// ─── #7822: isenção de linha `+` cujo e-mail JÁ ESTAVA na BASE do MESMO
// arquivo ──────────────────────────────────────────────────────────────────
//
// Achado ao vivo (#7662, bloqueou 2 rodadas independentes): acrescentar
// `email@newsletter.7min.ai` a DUAS chaves novas de `platform.config.json`
// não introduz PII — o endereço já vive no arquivo (`senders[]`) desde
// antes. O guard escaneava só linhas `+`, sem olhar se o e-mail já estava
// na base do MESMO arquivo.
//
// O PONTO CRÍTICO desta família de teste: quando a leitura da base falha
// (`git show` erra, arquivo novo sem base, git indisponível), o resultado
// tem que ser cannot-verify -> MANTÉM O BLOQUEIO. Ao contrário do resto
// deste hook (fail-OPEN por infra — git indisponível nunca trava
// `gh pr create`), esta isenção específica é fail-CLOSED: uma falha de
// verificação nunca pode virar "libere a linha".

describe("isEmailLineFullyExempt (#7822) — generalização de isAllowlistedEmailLine", () => {
  it("sem extraExemptSet (null) se comporta como isAllowlistedEmailLine", () => {
    assert.equal(isEmailLineFullyExempt("seu@email.com", null), true);
    assert.equal(isEmailLineFullyExempt("real@gmail.com", null), false);
  });

  it("isenta e-mail presente no extraExemptSet", () => {
    const exempt = new Set(["email@newsletter.7min.ai"]);
    assert.equal(isEmailLineFullyExempt('"email@newsletter.7min.ai"', exempt), true);
  });

  it("case-insensitive: extraExemptSet em minúsculas casa e-mail em qualquer caixa", () => {
    const exempt = new Set(["email@newsletter.7min.ai"]);
    assert.equal(isEmailLineFullyExempt("EMAIL@NEWSLETTER.7MIN.AI", exempt), true);
  });

  it("e-mail que NÃO está no extraExemptSet continua barrado", () => {
    const exempt = new Set(["email@newsletter.7min.ai"]);
    assert.equal(isEmailLineFullyExempt("outro.real@gmail.com", exempt), false);
  });

  it("linha mista: 1 e-mail isento + 1 e-mail novo -> continua barrada (mesma semântica do #7244)", () => {
    const exempt = new Set(["email@newsletter.7min.ai"]);
    assert.equal(
      isEmailLineFullyExempt('"email@newsletter.7min.ai", "novo.real@gmail.com"', exempt),
      false,
    );
  });

  it("extraExemptSet vazio nunca isenta nada", () => {
    assert.equal(isEmailLineFullyExempt("qualquer@gmail.com", new Set()), false);
  });
});

describe("extractEmailsSet (#7822)", () => {
  it("extrai todos os e-mails de um texto multi-linha, em minúsculas", () => {
    const content = '{ "a": "Foo@Bar.com", "b": "baz@qux.org" }\nmais texto sem email';
    const set = extractEmailsSet(content);
    assert.deepEqual([...set].sort(), ["baz@qux.org", "foo@bar.com"]);
  });

  it("texto sem e-mail -> Set vazio", () => {
    assert.equal(extractEmailsSet("nenhum email aqui").size, 0);
  });

  it("entrada não-string -> Set vazio, nunca lança", () => {
    assert.equal(extractEmailsSet(undefined).size, 0);
    assert.equal(extractEmailsSet(null).size, 0);
  });
});

describe("readBaseEmailSet (#7822)", () => {
  it("git show bem-sucedido -> Set dos e-mails do conteúdo da base", () => {
    const fakeGit = () => '"senders": ["email@newsletter.7min.ai"]';
    const result = readBaseEmailSet("platform.config.json", "abc123", "/repo", fakeGit as never);
    assert.deepEqual([...(result ?? [])], ["email@newsletter.7min.ai"]);
  });

  it("git show falhando (null) -> null, NUNCA Set vazio (cannot-verify != sem e-mails)", () => {
    const fakeGit = () => null;
    const result = readBaseEmailSet("novo.json", "abc123", "/repo", fakeGit as never);
    assert.equal(result, null);
  });
});

describe("buildBaseEmailsByFile (#7822)", () => {
  it("arquivo M com e-mail já na base -> entra no Map com o Set correto", () => {
    const nameStatus = [{ status: "M", path: "platform.config.json" }];
    const fakeGit = () => '"senders": ["email@newsletter.7min.ai"]';
    const map = buildBaseEmailsByFile(nameStatus, ["platform.config.json"], "abc", "/repo", fakeGit as never);
    assert.ok(map.get("platform.config.json")?.has("email@newsletter.7min.ai"));
  });

  it("arquivo NOVO (status A) nunca entra no Map — sem base, sem isenção possível", () => {
    const nameStatus = [{ status: "A", path: "novo-dump.json" }];
    let called = false;
    const fakeGit = () => {
      called = true;
      return "qualquer coisa";
    };
    const map = buildBaseEmailsByFile(nameStatus, ["novo-dump.json"], "abc", "/repo", fakeGit as never);
    assert.equal(map.has("novo-dump.json"), false);
    assert.equal(called, false, "nem deveria tentar git show pra arquivo status A");
  });

  it("git show falhando -> arquivo fica de FORA do Map (fail-closed)", () => {
    const nameStatus = [{ status: "M", path: "algum.json" }];
    const fakeGit = () => null;
    const map = buildBaseEmailsByFile(nameStatus, ["algum.json"], "abc", "/repo", fakeGit as never);
    assert.equal(map.has("algum.json"), false);
  });

  it("path de fixture nunca dispara git show", () => {
    const nameStatus = [{ status: "M", path: "test/fixtures/emails.json" }];
    let called = false;
    const fakeGit = () => {
      called = true;
      return "x";
    };
    buildBaseEmailsByFile(nameStatus, ["test/fixtures/emails.json"], "abc", "/repo", fakeGit as never);
    assert.equal(called, false);
  });
});

describe("findDangerousDiffContent com baseEmailsByFile (#7822) — casos (a)-(f) do teste de regressão", () => {
  it("(a) e-mail já presente na base do MESMO arquivo -> passa (caso real #7662)", () => {
    const nameStatus = [{ status: "M", path: "platform.config.json" }];
    const addedLines = new Map([
      ["platform.config.json", ['"always_consider_senders": ["email@newsletter.7min.ai"]']],
    ]);
    const baseEmails = new Map([["platform.config.json", new Set(["email@newsletter.7min.ai"])]]);
    assert.deepEqual(findDangerousDiffContent(nameStatus, addedLines, baseEmails), []);
  });

  it("(b) e-mail NOVO no mesmo arquivo (não está na base) -> barra", () => {
    const nameStatus = [{ status: "M", path: "platform.config.json" }];
    const addedLines = new Map([
      ["platform.config.json", ['"always_consider_senders": ["novo.assinante@exemplo.com"]']],
    ]);
    const baseEmails = new Map([["platform.config.json", new Set(["email@newsletter.7min.ai"])]]);
    const findings = findDangerousDiffContent(nameStatus, addedLines, baseEmails);
    assert.equal(findings.length, 1);
    assert.equal(findings[0].kind, "pii-email");
  });

  it("(c) e-mail existe em OUTRO arquivo da base, não neste -> barra (comparação é POR ARQUIVO)", () => {
    // O caso vizinho perigoso: mover um endereço real de um arquivo pra
    // outro não pode virar isenção — a base de "outro-arquivo.json" não diz
    // nada sobre o que já estava em "platform.config.json".
    const nameStatus = [{ status: "M", path: "platform.config.json" }];
    const addedLines = new Map([
      ["platform.config.json", ['"novo_campo": "movido@exemplo.com"']],
    ]);
    // A base do arquivo TOCADO (platform.config.json) NÃO tem esse e-mail —
    // ele só existia em "outro-arquivo.json" (não representado aqui, porque
    // o Map é por arquivo tocado).
    const baseEmails = new Map([["platform.config.json", new Set(["email@newsletter.7min.ai"])]]);
    const findings = findDangerousDiffContent(nameStatus, addedLines, baseEmails);
    assert.equal(findings.length, 1);
    assert.equal(findings[0].kind, "pii-email");
  });

  it("(d) arquivo NOVO (status A) cheio de e-mails -> barra (reconstituição do #6753 continua reprovando)", () => {
    const nameStatus = [{ status: "A", path: "scripts/_tmp_engagement_backup3/b29f6620_p1.json" }];
    const addedLines = new Map([
      [
        "scripts/_tmp_engagement_backup3/b29f6620_p1.json",
        ['{ "email": "sintetico.fixture@exemplo-teste.invalid" }'],
      ],
    ]);
    // baseEmailsByFile vazio simula o comportamento real de buildBaseEmailsByFile
    // pra status A (nunca entra no Map).
    const findings = findDangerousDiffContent(nameStatus, addedLines, new Map());
    const kinds = findings.map((f: { kind: string }) => f.kind);
    assert.ok(kinds.includes("runtime-artifact"));
    assert.ok(kinds.includes("pii-email"));
  });

  it("(e) git show da base falhando (cannot-verify) -> barra, NUNCA isenta por não ter conseguido ler", () => {
    const nameStatus = [{ status: "M", path: "platform.config.json" }];
    const addedLines = new Map([
      ["platform.config.json", ['"campo": "assinante.real@exemplo.com"']],
    ]);
    // baseEmailsByFile.get("platform.config.json") é undefined — exatamente
    // o que buildBaseEmailsByFile produz quando readBaseEmailSet devolve
    // null (git show falhou). NÃO É um Set vazio explícito — é ausência de
    // entrada no Map, e o comportamento tem que ser idêntico ao de nunca
    // ter chamado buildBaseEmailsByFile (default findDangerousDiffContent()).
    const baseEmails = new Map(); // path não presente == cannot-verify
    const findings = findDangerousDiffContent(nameStatus, addedLines, baseEmails);
    assert.equal(findings.length, 1);
    assert.equal(findings[0].kind, "pii-email");
  });

  it("(f) diferença só de CAIXA entre a linha adicionada e o e-mail da base -> isenta (mesma normalização de ALLOWLISTED_EMAILS)", () => {
    const nameStatus = [{ status: "M", path: "platform.config.json" }];
    const addedLines = new Map([
      ["platform.config.json", ['"campo": "EMAIL@NEWSLETTER.7MIN.AI"']],
    ]);
    const baseEmails = new Map([["platform.config.json", new Set(["email@newsletter.7min.ai"])]]);
    assert.deepEqual(findDangerousDiffContent(nameStatus, addedLines, baseEmails), []);
  });

  it("chamada SEM 3º argumento (retrocompatibilidade) continua funcionando sem isenção extra", () => {
    const nameStatus = [{ status: "M", path: "platform.config.json" }];
    const addedLines = new Map([
      ["platform.config.json", ['"campo": "algum@exemplo.com"']],
    ]);
    const findings = findDangerousDiffContent(nameStatus, addedLines);
    assert.equal(findings.length, 1);
  });
});

describe("isAllowlistedEmailLine — contrabando por substring (#7244, review da PR #7245)", () => {
  // O review perguntou se dá pra esconder e-mail real ao redor do literal
  // permitido. Dá NÃO, porque o match de `EMAIL_RE` é do TOKEN INTEIRO e
  // guloso: `notseu@email.com` casa inteiro e não bate nenhum literal, então
  // nada é removido e a linha segue barrada. Isso funciona hoje por
  // propriedade do `EMAIL_RE`, não por código desta allowlist — e é
  // exatamente por isso que precisa de teste: afrouxar o local-part de
  // `EMAIL_RE` no futuro reabriria o bypass sem nada acusar.
  it("prefixo colado no literal permitido -> continua barrado", () => {
    assert.equal(isAllowlistedEmailLine("notseu@email.com"), false);
    assert.equal(isAllowlistedEmailLine("jose.seu@email.com"), false);
  });

  it("sufixo de domínio colado no literal permitido -> continua barrado", () => {
    assert.equal(isAllowlistedEmailLine("seu@email.com.br"), false);
    assert.equal(isAllowlistedEmailLine("seu@email.computador.org"), false);
  });

  it("sub-endereçamento (+tag) no literal permitido -> continua barrado", () => {
    assert.equal(isAllowlistedEmailLine("x+seu@email.com"), false);
  });

  it("o literal EXATO segue permitido, inclusive com caixa diferente", () => {
    assert.equal(isAllowlistedEmailLine("seu@email.com"), true);
    assert.equal(isAllowlistedEmailLine("SEU@EMAIL.COM"), true);
  });
});

// ---------------------------------------------------------------------------
// #7241 — o guard era CEGO A WORKTREE: resolvia o diretório como
// `join(hookDir, "..", "..")`, que sempre aponta pro checkout PRINCIPAL, e
// inspecionava a branch que estivesse LÁ em vez da branch da PR.
//
// Duas direções de falha, e a 2ª é a grave:
//   1. falso positivo — recusa PR limpa por causa da branch alheia;
//   2. falso NEGATIVO — branch de worktree com PII real PASSA, porque o guard
//      olhou outra branch. Como overnight/develop abrem toda unidade em
//      worktree, esse era o caminho NORMAL.
// ---------------------------------------------------------------------------

describe("resolveRepoRootCandidates (#7241)", () => {
  const HOOK_DIR = "C:/repo/.claude/hooks";
  const MAIN = "C:/repo"; // = join(HOOK_DIR, "..", "..")
  const WORKTREE = "C:/repo/.claude/worktrees/fix-1234-algo";

  it("põe o cwd do payload PRIMEIRO — é de onde o gh pr create de fato saiu", () => {
    const out = resolveRepoRootCandidates(WORKTREE, HOOK_DIR);
    assert.equal(out[0], WORKTREE);
  });

  it("mantém o path derivado do hook como ÚLTIMO recurso, nunca como preferência", () => {
    const out = resolveRepoRootCandidates(WORKTREE, HOOK_DIR);
    const hookDerived = out[out.length - 1].replaceAll("\\", "/");
    assert.equal(hookDerived, MAIN, "o valor antigo vira fallback, não escolha");
    assert.ok(out.indexOf(WORKTREE) < out.length - 1, "worktree tem que vir antes do fallback");
  });

  it("ignora payload cwd ausente/vazio/não-string sem quebrar a ordem", () => {
    for (const vazio of [undefined, null, "", "   ", 42, {}]) {
      const out = resolveRepoRootCandidates(vazio, HOOK_DIR);
      assert.ok(out.length >= 1, `${String(vazio)}: ainda tem que sobrar candidato`);
      assert.equal(out[out.length - 1].replaceAll("\\", "/"), MAIN);
      assert.ok(!out.includes(vazio));
    }
  });

  it("deduplica o mesmo path (inclusive com barra invertida do Windows e barra final)", () => {
    // `C:\\repo\\` = o MESMO diretório que `join(HOOK_DIR, "..", "..")` resolve,
    // escrito com separador do Windows e barra final — tem que deduplicar.
    const out: string[] = resolveRepoRootCandidates("C:\\repo\\", HOOK_DIR);
    const norm = out.map((c: string) => c.replaceAll("\\", "/").replace(/\/+$/, ""));
    assert.equal(new Set(norm).size, norm.length, "nenhum path repetido");
  });
});

describe("resolveGitRoot (#7241)", () => {
  it("devolve o toplevel do PRIMEIRO candidato que é repo git", () => {
    const visto: string[] = [];
    const fakeGit = (_args: string[], cwd: string) => {
      visto.push(cwd);
      return cwd === "/wt" ? "/wt\n" : null;
    };
    const root = resolveGitRoot(["/wt", "/main"], fakeGit as never);
    assert.equal(root, "/wt");
    assert.deepEqual(visto, ["/wt"], "para no primeiro que resolve — nem chega no seguinte");
  });

  it("pula candidato que não é repo e segue pro próximo", () => {
    const fakeGit = (_args: string[], cwd: string) => (cwd === "/main" ? "/main\n" : null);
    assert.equal(resolveGitRoot(["/nao-e-repo", "/main"], fakeGit as never), "/main");
  });

  it("trata stdout vazio como não-resolvido (não devolve string vazia)", () => {
    const fakeGit = (_args: string[], cwd: string) => (cwd === "/vazio" ? "   \n" : "/ok\n");
    assert.equal(resolveGitRoot(["/vazio", "/outro"], fakeGit as never), "/ok");
  });

  it("devolve null quando nenhum candidato resolve — chamador faz fail-open", () => {
    assert.equal(resolveGitRoot(["/a", "/b"], (() => null) as never), null);
  });
});

describe("#7241 — âncora da regressão: worktree vence o checkout principal", () => {
  it("PR aberta de um worktree é julgada pelo WORKTREE, nunca pela branch do checkout principal", () => {
    const HOOK_DIR = "C:/repo/.claude/hooks";
    const WORKTREE = "C:/repo/.claude/worktrees/fix-7234-clarice-score";

    // Os DOIS são repos git válidos — é exatamente o cenário real: o principal
    // com a branch de outra sessão, o worktree com a branch da PR.
    const fakeGit = (_args: string[], cwd: string) => `${cwd.replaceAll("\\", "/")}\n`;

    const escolhido = resolveGitRoot(resolveRepoRootCandidates(WORKTREE, HOOK_DIR), fakeGit as never);

    assert.equal(escolhido, WORKTREE);
    assert.notEqual(
      escolhido,
      "C:/repo",
      "sem o fix, o guard inspecionava o checkout principal e julgava a branch errada",
    );
  });
});

// ---------------------------------------------------------------------------
// #7241 (revisão da PR #7256) — `cd` explícito do próprio comando.
//
// A doc do Claude Code garante que `cwd` do payload "follows Claude ... after
// Claude runs `cd`", mas o PreToolUse dispara ANTES da execução: num
// `cd <worktree> && gh pr create` (a forma como uma sessão em worktree abre a
// PR) o cwd do payload ainda é o ANTERIOR. Sem este candidato, o fix não
// cobriria nem o caso real que originou a issue.
//
// As asserções comparam por SUFIXO normalizado, nunca por path absoluto
// literal: `path.resolve` tem semântica diferente no Windows e no Linux (um
// "/b" vira "C:\b" no Windows), e este teste roda nos dois.
// ---------------------------------------------------------------------------

/** Normaliza separador pra asserção de sufixo funcionar em Windows e Linux. */
function norm(p: string | null): string {
  return (p ?? "").replaceAll("\\", "/");
}

describe("cdTargetFromCommand (#7241)", () => {
  const BASE = "/base/repo";

  it("extrai o alvo de 'cd <dir> && gh pr create' — o caso real da issue", () => {
    const alvo = cdTargetFromCommand(
      'cd ".claude/worktrees/fix-7234" && gh pr create --title x',
      BASE,
    );
    assert.ok(
      norm(alvo).endsWith("/.claude/worktrees/fix-7234"),
      `esperava terminar no worktree, veio: ${norm(alvo)}`,
    );
  });

  it("aceita aspas simples e path sem aspas", () => {
    assert.ok(norm(cdTargetFromCommand("cd 'wt-a' && gh pr create", BASE)).endsWith("/wt-a"));
    assert.ok(norm(cdTargetFromCommand("cd wt-b && gh pr create", BASE)).endsWith("/wt-b"));
  });

  it("resolve path relativo contra a base", () => {
    const alvo = cdTargetFromCommand("cd sub/dir && gh pr create", BASE);
    assert.ok(norm(alvo).endsWith("/base/repo/sub/dir"), norm(alvo));
  });

  it("com vários cd, vale o ÚLTIMO antes do gh", () => {
    const alvo = cdTargetFromCommand("cd primeiro && cd segundo && gh pr create", BASE);
    assert.ok(norm(alvo).endsWith("/segundo"), norm(alvo));
    assert.ok(!norm(alvo).endsWith("/primeiro"));
  });

  it("IGNORA cd que aparece depois do gh pr create", () => {
    assert.equal(cdTargetFromCommand("gh pr create --title x && cd depois", BASE), null);
  });

  it("sem cd, devolve null (caso comum, não é erro)", () => {
    assert.equal(cdTargetFromCommand("gh pr create --title x", BASE), null);
    assert.equal(cdTargetFromCommand("", BASE), null);
    assert.equal(cdTargetFromCommand(undefined, BASE), null);
  });

  it("'cd -' não vira candidato (destino não determinável estaticamente)", () => {
    assert.equal(cdTargetFromCommand("cd - && gh pr create", BASE), null);
  });
});

describe("#7241 — o cd do comando tem precedência sobre o cwd do payload", () => {
  it("payload.cwd no checkout de origem + cd pro worktree => vence o WORKTREE", () => {
    const HOOK_DIR = "/base/repo/.claude/hooks";
    const PAYLOAD_CWD = "/base/repo"; // ainda o cwd anterior: o cd é inline
    const cands = resolveRepoRootCandidates(
      PAYLOAD_CWD,
      HOOK_DIR,
      "cd .claude/worktrees/fix-7234 && gh pr create --title x",
    );

    assert.ok(
      norm(cands[0]).endsWith("/.claude/worktrees/fix-7234"),
      `o diretório onde o gh vai rodar tem que ser o 1º candidato, veio: ${norm(cands[0])}`,
    );

    // Com os dois sendo repos git válidos, é o worktree que é escolhido.
    const fakeGit = (_args: string[], cwd: string) => `${norm(cwd)}\n`;
    assert.ok(norm(resolveGitRoot(cands, fakeGit as never)).endsWith("/.claude/worktrees/fix-7234"));
  });

  it("sem cd no comando, a ordem anterior continua valendo (payload.cwd primeiro)", () => {
    const cands = resolveRepoRootCandidates("/wt", "/base/repo/.claude/hooks", "gh pr create -t x");
    assert.equal(cands[0], "/wt");
  });
});

describe("#9414 — isenção por caminho JSON `newsletter_auto_capture.senders`", () => {
  // Conteúdo SINTÉTICO de platform.config.json no HEAD da branch: um
  // remetente novo em `senders` e um e-mail novo em OUTRA chave.
  const headConfig = JSON.stringify(
    {
      newsletter_auto_capture: {
        senders: ["email@newsletter.7min.ai", "novo.remetente@newsletter-publica.example"],
        since_hours_by_sender: { "email@newsletter.7min.ai": 168 },
        always_consider_senders: ["email@newsletter.7min.ai"],
      },
      outra_chave: { contato: "pessoa.real@exemplo-teste.invalid" },
    },
    null,
    2,
  );
  const baseConfigEmails = new Set(["email@newsletter.7min.ai"]);
  const fakeGit = (args: string[]) => (args[1] === "HEAD:platform.config.json" ? headConfig : null);

  function run(addedLines: string[]) {
    const nameStatus = [{ status: "M", path: "platform.config.json" }];
    const added = new Map([["platform.config.json", addedLines]]);
    const baseEmails = new Map([["platform.config.json", new Set(baseConfigEmails)]]);
    addStructuralExemptions(baseEmails, added.keys(), "HEAD", "/repo", fakeGit as never);
    return findDangerousDiffContent(nameStatus, added, baseEmails);
  }

  it("(1) linha nova em `senders` passa", () => {
    assert.deepEqual(run(['    "novo.remetente@newsletter-publica.example",']), []);
  });

  it("(2) e-mail em outra chave do MESMO arquivo continua barrado", () => {
    const findings = run(['    "contato": "pessoa.real@exemplo-teste.invalid"']);
    assert.equal(findings.length, 1);
    assert.equal(findings[0].kind, "pii-email");
  });

  it("(2b) e-mail que está em `senders` E em outra chave não é isento (na dúvida, barra)", () => {
    const set = extractStructurallyExemptEmails(
      JSON.stringify({
        newsletter_auto_capture: {
          senders: ["dup@exemplo-teste.invalid"],
          always_consider_senders: ["dup@exemplo-teste.invalid"],
        },
      }),
      ["newsletter_auto_capture", "senders"],
    );
    assert.equal(set?.has("dup@exemplo-teste.invalid"), false);
  });

  it("(2c) e-mail como CHAVE de outro objeto também conta como 'outro lugar'", () => {
    const set = extractStructurallyExemptEmails(
      JSON.stringify({
        newsletter_auto_capture: {
          senders: ["k@exemplo-teste.invalid"],
          since_hours_by_sender: { "k@exemplo-teste.invalid": 1 },
        },
      }),
      ["newsletter_auto_capture", "senders"],
    );
    assert.equal(set?.size, 0);
  });

  it("(2c') chave JSON duplicada não esconde a ocorrência 'em outro lugar' (review PR #9426)", () => {
    const raw =
      '{"outra": "pii@exemplo-teste.invalid", "outra": "ok",' +
      ' "newsletter_auto_capture": {"senders": ["pii@exemplo-teste.invalid"]}}';
    const set = extractStructurallyExemptEmails(raw, ["newsletter_auto_capture", "senders"]);
    assert.equal(set?.has("pii@exemplo-teste.invalid"), false);
  });

  it("(2d) JSON inválido ou caminho ausente -> null (fail-closed)", () => {
    assert.equal(extractStructurallyExemptEmails("{ quebrado", ["newsletter_auto_capture", "senders"]), null);
    assert.equal(extractStructurallyExemptEmails("{}", ["newsletter_auto_capture", "senders"]), null);
  });

  it("(2e) git show falhando não acrescenta isenção -> remetente novo segue barrado", () => {
    const nameStatus = [{ status: "M", path: "platform.config.json" }];
    const added = new Map([["platform.config.json", ['"novo.remetente@newsletter-publica.example",']]]);
    const baseEmails = new Map([["platform.config.json", new Set(baseConfigEmails)]]);
    addStructuralExemptions(baseEmails, added.keys(), "HEAD", "/repo", (() => null) as never);
    assert.equal(findDangerousDiffContent(nameStatus, added, baseEmails).length, 1);
  });

  it("(2f) isenção vale só pro arquivo declarado — mesmo array em outro arquivo não isenta", () => {
    const nameStatus = [{ status: "M", path: "outro/platform.config.json" }];
    const added = new Map([["outro/platform.config.json", ['"novo.remetente@newsletter-publica.example",']]]);
    const baseEmails = new Map();
    addStructuralExemptions(baseEmails, added.keys(), "HEAD", "/repo", (() => headConfig) as never);
    assert.equal(findDangerousDiffContent(nameStatus, added, baseEmails).length, 1);
  });

  it("(3) fixture do incidente #6753 continua acusando, mesmo com a isenção estrutural ativa", () => {
    const dumpPath = "scripts/_tmp_engagement_backup3/b29f6620_p1.json";
    const nameStatus = [{ status: "A", path: dumpPath }];
    const added = new Map([[dumpPath, ['{ "email": "sintetico.fixture@exemplo-teste.invalid" }']]]);
    const baseEmails = new Map();
    addStructuralExemptions(baseEmails, added.keys(), "HEAD", "/repo", (() => headConfig) as never);
    const kinds = findDangerousDiffContent(nameStatus, added, baseEmails).map((f: { kind: string }) => f.kind);
    assert.ok(kinds.includes("runtime-artifact"));
    assert.ok(kinds.includes("pii-email"));
  });
});

describe("#12188 — isenção das CHAVES de `senders` em seed/newsletter-senders.json", () => {
  const SEED = "seed/newsletter-senders.json";
  // Conteúdo SINTÉTICO do registro no HEAD da branch: dois remetentes listados
  // e um e-mail que NÃO é remetente, colado dentro de um `reason`.
  const headSeed = JSON.stringify(
    {
      version: 1,
      senders: {
        "listado@newsletter-publica.example": { status: "aprovado", reason: "ok", decided_at: "2026-11-04" },
        "rejeitado@newsletter-publica.example": { status: "rejeitado", reason: "não-IA", decided_at: "2026-11-04" },
        "outro@newsletter-publica.example": {
          status: "aprovado",
          reason: "veio de pessoa.real@exemplo-teste.invalid",
          decided_at: "2026-11-04",
        },
      },
    },
    null,
    2,
  );
  const fakeGit = (args: string[]) => (args[1] === `HEAD:${SEED}` ? headSeed : null);

  // Arquivo NOVO na branch (status A): sem base, a isenção estrutural é a única.
  function run(addedLines: string[], git: (args: string[]) => string | null = fakeGit) {
    const nameStatus = [{ status: "A", path: SEED }];
    const added = new Map([[SEED, addedLines]]);
    const baseEmails = new Map();
    addStructuralExemptions(baseEmails, added.keys(), "HEAD", "/repo", git as never);
    return findDangerousDiffContent(nameStatus, added, baseEmails);
  }

  it("a entrada está registrada com shape object-keys", () => {
    const entry = STRUCTURAL_EMAIL_EXEMPTIONS.find((e: { file: string }) => e.file === SEED);
    assert.deepEqual(entry, { file: SEED, jsonPath: ["senders"], shape: "object-keys" });
  });

  it("(1) remetente listado (aprovado ou rejeitado) passa", () => {
    assert.deepEqual(
      run(['    "listado@newsletter-publica.example": {', '    "rejeitado@newsletter-publica.example": {']),
      [],
    );
  });

  it("(2) remetente FORA da lista continua barrado", () => {
    const findings = run(['    "fora.da.lista@newsletter-publica.example": {']);
    assert.equal(findings.length, 1);
    assert.equal(findings[0].kind, "pii-email");
  });

  it("(3) e-mail dentro de um VALOR (reason) continua barrado", () => {
    const findings = run(['      "reason": "veio de pessoa.real@exemplo-teste.invalid",']);
    assert.equal(findings.length, 1);
  });

  it("(4) chave que também aparece num valor não é isenta (na dúvida, barra)", () => {
    const set = extractStructurallyExemptEmails(
      JSON.stringify({ senders: { "dup@exemplo-teste.invalid": { reason: "dup@exemplo-teste.invalid" } } }),
      ["senders"],
      "object-keys",
    );
    assert.equal(set?.has("dup@exemplo-teste.invalid"), false);
  });

  it("(5) shape object-keys sobre um array, ou shape desconhecido -> null (fail-closed)", () => {
    assert.equal(extractStructurallyExemptEmails('{"senders": ["a@b.example"]}', ["senders"], "object-keys"), null);
    assert.equal(extractStructurallyExemptEmails('{"senders": {"a@b.example": {}}}', ["senders"], "chaves"), null);
  });

  it("(6) git show falhando não isenta -> remetente listado segue barrado", () => {
    assert.equal(run(['    "listado@newsletter-publica.example": {'], () => null).length, 1);
  });

  it("(7) o mesmo objeto em outro arquivo não isenta", () => {
    const other = "seed/outro.json";
    const added = new Map([[other, ['    "listado@newsletter-publica.example": {']]]);
    const baseEmails = new Map();
    addStructuralExemptions(baseEmails, added.keys(), "HEAD", "/repo", (() => headSeed) as never);
    assert.equal(findDangerousDiffContent([{ status: "A", path: other }], added, baseEmails).length, 1);
  });

  // Pulado enquanto o seed não existe no checkout: a isenção entra em master
  // numa PR própria, antes da PR que cria o seed (#12188).
  it("(8) o seed REAL do repo é isento por inteiro (nenhuma linha do arquivo acusa)", { skip: !existsSync(SEED) }, () => {
    const real = readFileSync(SEED, "utf8");
    assert.deepEqual(run(real.split("\n"), () => real), []);
  });
});

// #16383: endereços montados em runtime para não reprovar o check da árvore
const AT = String.fromCharCode(64);
const REAL = ["pessoa.sintetica", "provedor-qualquer.com.br"].join(AT);
const GMAIL = ["pessoa.sintetica.16383", "gmail.com"].join(AT);
const OK = ["leitor", "example.com"].join(AT);

describe("hook de PII sem isenção de teste (#16383)", () => {
  const run = (path: string, line: string) =>
    findDangerousDiffContent([{ status: "M", path }], new Map([[path, [line]]]));

  it("e-mail fora da allowlist em test/ bloqueia", () => {
    assert.equal(run("test/a.test.ts", `const x = "${REAL}";`).length, 1);
    assert.equal(run("test/a.test.ts", `const x = ["${OK}", "${GMAIL}"];`).length, 1);
  });

  it("e-mail fictício em test/ passa", () => {
    assert.deepEqual(run("test/a.test.ts", `const x = "${OK}";`), []);
  });
});

describe("hook de PII sem git (#16431)", () => {
  it("não achar o repo avisa em systemMessage em vez de sair calado", { skip: process.platform === "win32" }, () => {
    const hook = fileURLToPath(new URL("../.claude/hooks/block-pr-create-pii-runtime-artifacts.mjs", import.meta.url));
    const input = JSON.stringify({ tool_name: "Bash", tool_input: { command: "gh pr create" }, cwd: "/" });
    const r = spawnSync(process.execPath, [hook], { input, encoding: "utf8", env: { PATH: "" } });
    assert.equal(r.status, 0, r.stderr);
    assert.match(JSON.parse(r.stdout).systemMessage, /NÃO auditou.*git rev-parse falhou/);
  });
});
