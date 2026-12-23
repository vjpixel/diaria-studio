/**
 * test/gh-wrapper.test.ts (#8884)
 *
 * Regressão do wrapper `hermes/scripts/gh-wrapper.mjs` — fecha as duas
 * brechas documentadas na #8827/#8880 que `.claude/hooks/block-gh-comment-
 * secrets.mjs` não cobre: corpo dinâmico (`--body "$VAR"`, argv já
 * expandido) e qualquer processo fora do Claude Code (agente Hermes, cron).
 *
 * Duas camadas: (1) `lib/gh-wrapper-core.mjs` — lógica pura, testada com
 * dependências injetadas, sem spawnar nada; (2) ponta a ponta — spawna o
 * script real via `node hermes/scripts/gh-wrapper.mjs`, com um `gh` FALSO no
 * PATH (nunca o real), pra provar que (a) segredo bloqueia antes de chamar o
 * `gh` falso, e (b) comando limpo passa argv/stdin intactos pro `gh` falso.
 *
 * Guard de publicação: nenhum teste roda `gh pr comment`/`gh issue comment`
 * de verdade — só o `gh` FALSO deste diretório de teste, e os segredos são
 * sintéticos montados em runtime (nunca um literal com formato real, pelo
 * mesmo motivo do `test/block-gh-comment-secrets.test.ts`).
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, realpathSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { fakeGhEnv, withoutGhCredentials, writeFakeGh } from "./_helpers/fake-gh.ts";

import {
  isPublishingInvocation,
  requiresStdin,
  collectTextsToCheck,
  evaluateGhInvocation,
  normalizeArgv,
} from "../hermes/scripts/lib/gh-wrapper-core.mjs";
import { findRealGh } from "../hermes/scripts/gh-wrapper.mjs";

/**
 * #11243: pulado só no Windows (Neo); no CI Linux e no `300` roda normal.
 * #11489: o skip fica só nos `it` que dependem de PATH POSIX (`findRealGh`,
 * separador `:`) ou que EXECUTAM o `gh` falso (repasse, symlink). No Windows,
 * um `gh` falso no PATH herdado perde para o `gh.exe` real (incidente da
 * #11487); os casos de "bloqueia segredo" rodam com PATH ISOLADO
 * (`runWrapperIsolated`), sem nenhum `gh` real alcançável.
 */
const SKIP_WIN32 = process.platform === "win32" && "#11243: gh-wrapper só é instalado no 300 (Linux): PATH separado por ':' e gh falso com shebang";

// Sintético — nunca um literal com formato real (ver docstring acima).
const OR_KEY = "sk-or-v1-" + "a1b2c3d4".repeat(8);

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const WRAPPER_PATH = join(ROOT, "hermes/scripts/gh-wrapper.mjs");

describe("isPublishingInvocation (#8884)", () => {
  it("reconhece os subcomandos que publicam", () => {
    for (const argv of [
      ["pr", "comment", "1", "--body", "x"],
      ["issue", "comment", "1", "--body-file", "f.md"],
      ["pr", "create", "--title", "t", "--body", "b"],
      ["release", "create", "v1", "--notes-file", "n.md"],
      ["gist", "create", "a.txt"],
      ["api", "repos/o/r/issues/1/comments", "-f", "body=x"],
      ["api", "repos/o/r/pulls/1/reviews", "-X", "POST", "-f", "body=x"],
    ]) {
      assert.ok(isPublishingInvocation(argv), JSON.stringify(argv));
    }
  });
  it("ignora leitura", () => {
    assert.ok(!isPublishingInvocation(["pr", "view", "1"]));
    assert.ok(!isPublishingInvocation(["api", "repos/o/r/issues/1/comments", "--jq", ".[].id"]));
    assert.ok(!isPublishingInvocation(["issue", "list"]));
  });

  it("#8891: -X/--method ANTES do path não confunde o valor da flag com o path", () => {
    // Reprodução literal da issue: com "-X PATCH" antes do path posicional,
    // o path acabava sendo o token "PATCH" (1º sem "-"), então touchesTarget
    // dava false e o guard de segredo era pulado.
    assert.ok(
      isPublishingInvocation(["api", "-X", "PATCH", "repos/o/r/pulls/1", "-f", "body=x"]),
    );
    assert.ok(
      isPublishingInvocation(["api", "--method", "PATCH", "repos/o/r/pulls/1", "-f", "body=x"]),
    );
    assert.ok(
      isPublishingInvocation(["api", "-X", "POST", "repos/o/r/issues/1/labels", "-f", "labels[]=x"]),
    );
  });

  it("#8891: argv reais de setPrBodyRest e addPrLabelsRest (scripts/lib/gh-pr-safe-edit.ts)", () => {
    // setPrBodyRest
    assert.ok(
      isPublishingInvocation(["api", "-X", "PATCH", "repos/{owner}/{repo}/pulls/1", "-f", "body=x"]),
    );
    // addPrLabelsRest
    assert.ok(
      isPublishingInvocation([
        "api",
        "-X",
        "POST",
        "repos/{owner}/{repo}/issues/1/labels",
        "-f",
        "labels[]=P1",
        "-f",
        "labels[]=bug",
      ]),
    );
  });

  it("#8891: outras flags de valor do gh api também não viram o path por engano", () => {
    assert.ok(
      isPublishingInvocation([
        "api",
        "-H",
        "Accept: application/vnd.github+json",
        "repos/o/r/pulls/1",
        "-X",
        "PATCH",
        "-f",
        "body=x",
      ]),
    );
    // --flag=valor não consome o próximo token — path continua sendo achado corretamente
    assert.ok(
      isPublishingInvocation(["api", "--method=PATCH", "repos/o/r/pulls/1", "-f", "body=x"]),
    );
  });
});

describe("requiresStdin (#8884)", () => {
  it("detecta --body-file -, -F campo=@-, e gist create -", () => {
    assert.ok(requiresStdin(["pr", "comment", "1", "--body-file", "-"]));
    assert.ok(requiresStdin(["api", "x/comments", "-F", "body=@-"]));
    assert.ok(requiresStdin(["gist", "create", "-"]));
  });
  it("comando com arquivo/valor literal não precisa de stdin", () => {
    assert.ok(!requiresStdin(["pr", "comment", "1", "--body-file", "f.md"]));
    assert.ok(!requiresStdin(["pr", "comment", "1", "--body", "texto"]));
  });
});

describe("collectTextsToCheck / evaluateGhInvocation (#8884)", () => {
  it("resolve --body inline (o caso que o hook do Claude Code não cobre)", () => {
    // Simula `gh pr comment 1 --body "$X"` já EXPANDIDO pelo shell.
    const r = evaluateGhInvocation(["pr", "comment", "1", "--body", `log: ${OR_KEY}`], {});
    assert.ok(r.blocked);
    assert.ok(r.secrets?.includes("OpenRouter"));
  });
  it("resolve --body-file lendo o arquivo real", () => {
    const r = evaluateGhInvocation(["pr", "comment", "1", "--body-file", "s.txt"], {
      readFileSync: () => `dump ${OR_KEY}`,
    });
    assert.ok(r.blocked);
  });
  it("resolve stdin quando --body-file usa -", () => {
    const r = evaluateGhInvocation(["pr", "comment", "1", "--body-file", "-"], {
      stdinText: `via stdin: ${OR_KEY}`,
    });
    assert.ok(r.blocked);
  });
  it("resolve -F campo=@arquivo e -F campo=valor literal", () => {
    const withFile = evaluateGhInvocation(["api", "x/comments", "-F", "body=@s.txt"], {
      readFileSync: () => OR_KEY,
    });
    assert.ok(withFile.blocked);
    const clean = evaluateGhInvocation(["api", "x/comments", "-F", "n=1"], {});
    assert.equal(clean.blocked, false);
  });
  it("resolve posicional de gh gist create (a descrição também é coletada desde #9055)", () => {
    const r = evaluateGhInvocation(["gist", "create", "-d", "minha desc", "a.txt"], {
      readFileSync: () => OR_KEY,
    });
    assert.ok(r.blocked);
    assert.deepEqual(collectTextsToCheck(["gist", "create", "-d", "minha desc", "a.txt"], {}), ["minha desc", ""]);
  });
  it("comando limpo e comando que não publica não bloqueiam", () => {
    assert.equal(evaluateGhInvocation(["pr", "comment", "1", "--body", "LGTM"], {}).blocked, false);
    assert.equal(evaluateGhInvocation(["pr", "view", "1"], {}).blocked, false);
  });
  it("#16378: arquivo de corpo ilegível é recusado", () => {
    const r = evaluateGhInvocation(["pr", "comment", "1", "--body-file", "nope.md"], {
      readFileSync: () => {
        throw new Error("ENOENT");
      },
    });
    assert.equal(r.blocked, true);
    assert.deepEqual(r.unreadable, ["nope.md"]);
  });
});

describe("#8950: -F/-F - em pr/issue (short form de --body-file/--notes-file)", () => {
  it("-F é reconhecido como body-file em pr/issue comment/create/edit, não como field do gh api", () => {
    assert.ok(isPublishingInvocation(["pr", "comment", "1", "-F", "f.md"]));
    assert.ok(isPublishingInvocation(["issue", "create", "-F", "f.md"]));
    assert.ok(isPublishingInvocation(["release", "create", "v1", "-F", "n.md"]));
  });
  it("-F - pede stdin em pr/issue (antes só --body-file/--notes-file por extenso eram vistos)", () => {
    assert.ok(requiresStdin(["pr", "comment", "1", "-F", "-"]));
    assert.ok(requiresStdin(["issue", "comment", "1", "-F", "-"]));
  });
  it("bloqueia segredo lido via -F arquivo (forma curta)", () => {
    const r = evaluateGhInvocation(["pr", "comment", "1", "-F", "s.txt"], {
      readFileSync: () => `dump ${OR_KEY}`,
    });
    assert.ok(r.blocked);
  });
  it("bloqueia segredo vindo por stdin via -F - (forma curta)", () => {
    const r = evaluateGhInvocation(["issue", "comment", "1", "-F", "-"], {
      stdinText: `via stdin: ${OR_KEY}`,
    });
    assert.ok(r.blocked);
  });
  it("gh api continua tratando -F como field key=value, não como body-file", () => {
    // -F aqui é `campo=valor` — não deve tentar ler "n=1" como path de arquivo.
    const r = evaluateGhInvocation(["api", "repos/o/r/issues/1/comments", "-F", "n=1"], {
      readFileSync: () => {
        throw new Error("nunca deveria ler arquivo aqui");
      },
    });
    assert.equal(r.blocked, false);
  });
});

describe("#8950: pr/issue close --comment / -c publicam", () => {
  it("isPublishingInvocation reconhece close", () => {
    assert.ok(isPublishingInvocation(["pr", "close", "1", "--comment", "x"]));
    assert.ok(isPublishingInvocation(["issue", "close", "1", "-c", "x"]));
  });
  it("bloqueia segredo em --comment/-c de close", () => {
    const r1 = evaluateGhInvocation(["pr", "close", "1", "--comment", `fechando: ${OR_KEY}`], {});
    assert.ok(r1.blocked);
    const r2 = evaluateGhInvocation(["issue", "close", "1", "-c", `fechando: ${OR_KEY}`], {});
    assert.ok(r2.blocked);
  });
  it("close sem --comment/-c não publica nada (nada a checar)", () => {
    assert.equal(evaluateGhInvocation(["pr", "close", "1"], {}).blocked, false);
  });
  it("close --comment limpo passa", () => {
    assert.equal(evaluateGhInvocation(["pr", "close", "1", "--comment", "resolvido no #123"], {}).blocked, false);
  });
});

describe("#8950: normalização de --flag=valor", () => {
  it("--body=, --title=, --notes=, --comment= são resolvidos como o par flag+valor", () => {
    assert.deepEqual(normalizeArgv(["pr", "comment", "1", "--body=oi"]), ["pr", "comment", "1", "--body", "oi"]);
    assert.deepEqual(normalizeArgv(["pr", "close", "1", "--comment=oi"]), ["pr", "close", "1", "--comment", "oi"]);
  });
  it("bloqueia segredo passado como --body=SEGREDO", () => {
    const r = evaluateGhInvocation(["pr", "comment", "1", `--body=log: ${OR_KEY}`], {});
    assert.ok(r.blocked);
  });
  it("bloqueia segredo passado como --title=SEGREDO", () => {
    const r = evaluateGhInvocation(["pr", "create", `--title=${OR_KEY}`, "--body", "b"], {});
    assert.ok(r.blocked);
  });
  it("bloqueia segredo passado como --comment=SEGREDO em close", () => {
    const r = evaluateGhInvocation(["issue", "close", "1", `--comment=${OR_KEY}`], {});
    assert.ok(r.blocked);
  });
  it("--body-file=arquivo é lido (forma com =)", () => {
    const r = evaluateGhInvocation(["pr", "comment", "1", "--body-file=s.txt"], {
      readFileSync: () => OR_KEY,
    });
    assert.ok(r.blocked);
  });
  it("--input=arquivo (gh api) é lido (forma com =)", () => {
    const r = evaluateGhInvocation(["api", "repos/o/r/issues/1/comments", "--input=s.txt"], {
      readFileSync: () => OR_KEY,
    });
    assert.ok(r.blocked);
  });
  it("--field=body=valor (gh api) normaliza sem quebrar o key=value interno", () => {
    const r = evaluateGhInvocation(["api", "repos/o/r/issues/1/comments", `--field=body=${OR_KEY}`], {});
    assert.ok(r.blocked);
  });
});

describe("#8950: gh api --input sem -X conta como publicação", () => {
  it("isPublishingInvocation reconhece --input mesmo sem -X/--method", () => {
    assert.ok(isPublishingInvocation(["api", "repos/o/r/issues/1/comments", "--input", "f.json"]));
  });
  it("bloqueia segredo em --input sem -X", () => {
    const r = evaluateGhInvocation(["api", "repos/o/r/issues/1/comments", "--input", "s.json"], {
      readFileSync: () => `{"body":"${OR_KEY}"}`,
    });
    assert.ok(r.blocked);
  });
  it("stdin de --input - (sem -X) também é checado", () => {
    const r = evaluateGhInvocation(["api", "repos/o/r/issues/1/comments", "--input", "-"], {
      stdinText: `{"body":"${OR_KEY}"}`,
    });
    assert.ok(r.blocked);
    assert.ok(requiresStdin(["api", "repos/o/r/issues/1/comments", "--input", "-"]));
  });
});

describe("#8950 (follow-up): short flag colada ao valor (-Fcorpo.md, -F-, -btexto, -ccomentario, -fcampo=valor)", () => {
  it("normalizeArgv separa -F/-b/-t/-n coladas ao valor em pr/issue/release", () => {
    assert.deepEqual(normalizeArgv(["pr", "comment", "1", "-Fcorpo.md"]), ["pr", "comment", "1", "-F", "corpo.md"]);
    assert.deepEqual(normalizeArgv(["pr", "comment", "1", "-btexto"]), ["pr", "comment", "1", "-b", "texto"]);
    assert.deepEqual(normalizeArgv(["issue", "close", "1", "-ccomentario"]), ["issue", "close", "1", "-c", "comentario"]);
    assert.deepEqual(normalizeArgv(["api", "x/comments", "-fcampo=valor"]), ["api", "x/comments", "-f", "campo=valor"]);
  });
  it("-F- (stdin colado, sem espaço) normaliza para [\"-F\", \"-\"]", () => {
    assert.deepEqual(normalizeArgv(["pr", "comment", "1", "-F-"]), ["pr", "comment", "1", "-F", "-"]);
  });
  it("requiresStdin detecta -F- colado", () => {
    assert.ok(requiresStdin(["pr", "comment", "1", "-F-"]));
    assert.ok(requiresStdin(["issue", "comment", "1", "-F-"]));
  });
  it("bloqueia segredo em -Fcorpo.md (arquivo, forma curta colada)", () => {
    const r = evaluateGhInvocation(["pr", "comment", "1", "-Fcorpo.md"], {
      readFileSync: () => `dump ${OR_KEY}`,
    });
    assert.ok(r.blocked);
  });
  it("bloqueia segredo em -F- (stdin, forma curta colada)", () => {
    const r = evaluateGhInvocation(["issue", "comment", "1", "-F-"], {
      stdinText: `via stdin: ${OR_KEY}`,
    });
    assert.ok(r.blocked);
  });
  it("bloqueia segredo em -btexto (--body colado)", () => {
    const r = evaluateGhInvocation(["pr", "comment", "1", `-blog: ${OR_KEY}`], {});
    assert.ok(r.blocked);
  });
  it("bloqueia segredo em -ccomentario (--comment de close, colado)", () => {
    const r = evaluateGhInvocation(["pr", "close", "1", `-cfechando: ${OR_KEY}`], {});
    assert.ok(r.blocked);
  });
  it("bloqueia segredo em -fcampo=valor (gh api --raw-field colado)", () => {
    const r = evaluateGhInvocation(["api", "repos/o/r/issues/1/comments", `-fbody=${OR_KEY}`], {});
    assert.ok(r.blocked);
  });
  it("-c colado NÃO é tratado como valor em `pr review` (lá -c/--comment é booleano, sem valor)", () => {
    // `-caprovado` não é sintaxe real do gh review (o -c de review não aceita valor),
    // mas o ponto do teste é que normalizeArgv não pode inventar um split aqui:
    // shortValueFlagsFor("pr","review") não inclui "-c".
    assert.deepEqual(normalizeArgv(["pr", "review", "1", "-c"]), ["pr", "review", "1", "-c"]);
  });
  it("-f colado NÃO é reinterpretado em `pr create` (lá -f/--fill é booleano, sem valor)", () => {
    assert.deepEqual(normalizeArgv(["pr", "create", "-f", "--title", "t"]), [
      "pr",
      "create",
      "-f",
      "--title",
      "t",
    ]);
  });
  it("gh api continua distinguindo -F campo=valor colado de -F arquivo (nunca lê arquivo aqui)", () => {
    const r = evaluateGhInvocation(["api", "repos/o/r/issues/1/comments", "-Fn=1"], {
      readFileSync: () => {
        throw new Error("nunca deveria ler arquivo aqui");
      },
    });
    assert.equal(r.blocked, false);
  });
});

describe("#9020: normalizeArgv não reinterpreta VALOR de flag como flag", () => {
  it("--body \"--token=SEGREDO\" não é splitado — o token inteiro segue como valor", () => {
    assert.deepEqual(normalizeArgv(["pr", "comment", "1", "--body", "--token=ghp_XXXX"]), [
      "pr",
      "comment",
      "1",
      "--body",
      "--token=ghp_XXXX",
    ]);
  });
  it("--body \"-tghp_XXXX\" não é splitado como flag curta colada", () => {
    assert.deepEqual(normalizeArgv(["pr", "comment", "1", "--body", "-tghp_XXXX"]), [
      "pr",
      "comment",
      "1",
      "--body",
      "-tghp_XXXX",
    ]);
  });
  it("bloqueia segredo em --body \"--token=SEGREDO\" (regressão do #8950, achada no #9020)", () => {
    const r = evaluateGhInvocation(["pr", "comment", "1", "--body", `--token=${OR_KEY}`], {});
    assert.ok(r.blocked, "segredo inteiro precisa chegar em collectTextsToCheck, não só o pedaço pós-split");
    assert.ok(r.secrets?.includes("OpenRouter"));
  });
  it("bloqueia segredo em --body \"-tSEGREDO\" (mesma regressão, forma curta colada)", () => {
    const r = evaluateGhInvocation(["pr", "comment", "1", "--body", `-t${OR_KEY}`], {});
    assert.ok(r.blocked);
  });
  it("gh api: -X PATCH seguido de -f com valor iniciado por --x= não confunde a flag seguinte", () => {
    const r = evaluateGhInvocation(
      ["api", "-X", "PATCH", "repos/o/r/pulls/1", "-f", `body=--token=${OR_KEY}`],
      {},
    );
    assert.ok(r.blocked);
  });
  it("valor limpo que começa com -- continua passando intacto", () => {
    const r = evaluateGhInvocation(["pr", "comment", "1", "--body", "--isso é só texto normal"], {});
    assert.equal(r.blocked, false);
  });
});

describe("#9020: pr/issue reopen --comment/-c publicam", () => {
  it("isPublishingInvocation reconhece reopen", () => {
    assert.ok(isPublishingInvocation(["pr", "reopen", "1", "--comment", "x"]));
    assert.ok(isPublishingInvocation(["issue", "reopen", "1", "-c", "x"]));
  });
  it("bloqueia segredo em --comment/-c de reopen", () => {
    const r1 = evaluateGhInvocation(["pr", "reopen", "1", "--comment", `reabrindo: ${OR_KEY}`], {});
    assert.ok(r1.blocked);
    const r2 = evaluateGhInvocation(["issue", "reopen", "1", "-c", `reabrindo: ${OR_KEY}`], {});
    assert.ok(r2.blocked);
  });
  it("reopen sem --comment/-c não publica nada (nada a checar)", () => {
    assert.equal(evaluateGhInvocation(["pr", "reopen", "1"], {}).blocked, false);
  });
  it("reopen --comment limpo passa", () => {
    assert.equal(evaluateGhInvocation(["issue", "reopen", "1", "--comment", "reaberta por engano"], {}).blocked, false);
  });
});

describe("#9020: pr merge --body/-b e --subject/-t publicam", () => {
  it("isPublishingInvocation reconhece merge", () => {
    assert.ok(isPublishingInvocation(["pr", "merge", "1", "--body", "x"]));
    assert.ok(isPublishingInvocation(["pr", "merge", "1", "--subject", "x"]));
  });
  it("bloqueia segredo em --body/-b de merge", () => {
    const r1 = evaluateGhInvocation(["pr", "merge", "1", "--body", `mergeando: ${OR_KEY}`], {});
    assert.ok(r1.blocked);
    const r2 = evaluateGhInvocation(["pr", "merge", "1", "-b", `mergeando: ${OR_KEY}`], {});
    assert.ok(r2.blocked);
  });
  it("bloqueia segredo em --subject/-t de merge", () => {
    const r1 = evaluateGhInvocation(["pr", "merge", "1", "--subject", `assunto: ${OR_KEY}`], {});
    assert.ok(r1.blocked);
    const r2 = evaluateGhInvocation(["pr", "merge", "1", "-t", `assunto: ${OR_KEY}`], {});
    assert.ok(r2.blocked);
  });
  it("merge sem --body/--subject não publica nada (nada a checar)", () => {
    assert.equal(evaluateGhInvocation(["pr", "merge", "1", "--squash"], {}).blocked, false);
  });
  it("merge --body/--subject limpos passam", () => {
    assert.equal(
      evaluateGhInvocation(["pr", "merge", "1", "--body", "resolve #123", "--subject", "fix: bug"], {}).blocked,
      false,
    );
  });
});

describe("#9029: flag reconhecida cujo VALOR é o nome de outra flag reconhecida", () => {
  it("bloqueia `pr create --title --body SEGREDO` (repro da issue)", () => {
    const r = evaluateGhInvocation(["pr", "create", "--title", "--body", OR_KEY], {});
    assert.ok(r.blocked, "o token depois de `--body` precisa ser inspecionado");
    assert.ok(r.secrets?.includes("OpenRouter"));
  });
  it("bloqueia a ordem inversa `pr create --body --title SEGREDO`", () => {
    assert.ok(evaluateGhInvocation(["pr", "create", "--body", "--title", OR_KEY], {}).blocked);
  });
  it("bloqueia forma curta encadeada `issue comment 1 -b -t SEGREDO`", () => {
    assert.ok(evaluateGhInvocation(["issue", "comment", "1", "-b", "-t", OR_KEY], {}).blocked);
  });
  it("bloqueia body-flag seguida de file-flag: `pr comment 1 --body -F arquivo`", () => {
    const r = evaluateGhInvocation(["pr", "comment", "1", "--body", "-F", "/tmp/x.md"], {
      readFileSync: (p: string) => (p === "/tmp/x.md" ? `vaza ${OR_KEY}` : ""),
    });
    assert.ok(r.blocked);
  });
  it("bloqueia close `--comment --comment SEGREDO`", () => {
    assert.ok(evaluateGhInvocation(["pr", "close", "1", "--comment", "--comment", OR_KEY], {}).blocked);
  });
  it("ambos os tokens são coletados (valor literal e flag seguinte)", () => {
    assert.deepEqual(collectTextsToCheck(["pr", "create", "--title", "--body", "texto"], {}), ["--body", "texto"]);
  });
  it("encadeamento limpo não bloqueia", () => {
    assert.equal(evaluateGhInvocation(["pr", "create", "--title", "--body", "texto normal"], {}).blocked, false);
  });
  it("argv comum continua coletando cada texto uma vez", () => {
    assert.deepEqual(collectTextsToCheck(["pr", "create", "--title", "t", "--body", "b"], {}), ["t", "b"]);
  });
});

describe("#9030: flag global ANTES do subcomando", () => {
  it("isPublishingInvocation reconhece `--repo o/r pr comment` (repro da issue)", () => {
    assert.ok(isPublishingInvocation(["--repo", "o/r", "pr", "comment", "1", "--body", "x"]));
  });
  it("bloqueia `gh --repo o/r pr comment 1 --body SEGREDO`", () => {
    const r = evaluateGhInvocation(["--repo", "o/r", "pr", "comment", "1", "--body", OR_KEY], {});
    assert.ok(r.blocked);
    assert.ok(r.secrets?.includes("OpenRouter"));
  });
  it("bloqueia formas -R valor, -Rvalor e --repo=valor", () => {
    for (const lead of [["-R", "o/r"], ["-Ro/r"], ["--repo=o/r"]]) {
      const r = evaluateGhInvocation([...lead, "issue", "comment", "1", "-b", OR_KEY], {});
      assert.ok(r.blocked, `lead=${JSON.stringify(lead)}`);
    }
  });
  it("repo chamado `pr` não é confundido com o comando (`-R pr issue comment`)", () => {
    const r = evaluateGhInvocation(["-R", "pr", "issue", "comment", "1", "--body", OR_KEY], {});
    assert.ok(r.blocked);
  });
  it("flag global booleana/desconhecida antes do comando publicador", () => {
    assert.ok(evaluateGhInvocation(["--verbose", "pr", "comment", "1", "--body", OR_KEY], {}).blocked);
    assert.ok(evaluateGhInvocation(["--xyz", "val", "pr", "comment", "1", "--body", OR_KEY], {}).blocked);
  });
  it("gh api com flag global antes: `--repo o/r api -X POST repos/o/r/issues/1/comments -f body=SEGREDO`", () => {
    const r = evaluateGhInvocation(
      ["--repo", "o/r", "api", "-X", "POST", "repos/o/r/issues/1/comments", "-f", `body=${OR_KEY}`],
      {},
    );
    assert.ok(r.blocked);
  });
  it("requiresStdin enxerga `--body-file -` com flag global antes", () => {
    assert.ok(requiresStdin(["--repo", "o/r", "pr", "comment", "1", "--body-file", "-"]));
  });
  it("normalizeArgv desloca as flags iniciais pro fim (não descarta)", () => {
    assert.deepEqual(normalizeArgv(["--repo", "o/r", "pr", "comment", "1", "--body=x"]), [
      "pr",
      "comment",
      "1",
      "--body",
      "x",
      "--repo",
      "o/r",
    ]);
  });
  it("flag de corpo ANTES do comando continua inspecionada (`gh --body SEGREDO pr comment 1`)", () => {
    // o cobra repassa flags anteriores ao comando pro subcomando — descartá-las abriria buraco
    assert.ok(evaluateGhInvocation(["--body", OR_KEY, "pr", "comment", "1"], {}).blocked);
  });
  it("flag entre comando e subcomando (`gh pr -R o/r comment 1 --body SEGREDO`)", () => {
    assert.ok(isPublishingInvocation(["pr", "-R", "o/r", "comment", "1", "--body", "x"]));
    assert.ok(evaluateGhInvocation(["pr", "-R", "o/r", "comment", "1", "--body", OR_KEY], {}).blocked);
    assert.ok(evaluateGhInvocation(["issue", "--body", OR_KEY, "comment", "1"], {}).blocked);
  });
  it("gh api: `-R o/r` antes de `api` não vira o path posicional", () => {
    assert.ok(isPublishingInvocation(["-R", "o/r", "api", "repos/o/r/issues/1/comments", "-f", "body=x"]));
  });
  it("leitura com flag global antes continua não publicando", () => {
    assert.equal(isPublishingInvocation(["--repo", "o/r", "pr", "view", "1"]), false);
    assert.equal(evaluateGhInvocation(["-R", "o/r", "issue", "list"], {}).blocked, false);
  });
});

// Sintético montado em runtime — nunca um literal com formato real.
const GH_TOKEN = "gh" + "p_" + "A1b2C3d4".repeat(5);

describe("#9055: descrição de `gh gist create` (-d/--desc) é inspecionada", () => {
  it("segredo em -d/--desc bloqueia, em todas as formas de sintaxe", () => {
    for (const argv of [
      ["gist", "create", "-d", OR_KEY, "a.txt"],
      ["gist", "create", "--desc", OR_KEY, "a.txt"],
      ["gist", "create", `--desc=${OR_KEY}`, "a.txt"],
      ["gist", "create", `-d${OR_KEY}`, "a.txt"],
      ["gist", "create", "a.txt", "-d", OR_KEY],
      ["--repo", "o/r", "gist", "create", "-d", OR_KEY, "a.txt"],
      // valor que parece flag (#9020) — não pode ser splitado/perdido
      ["gist", "create", "--desc", `--token=${OR_KEY}`, "a.txt"],
    ]) {
      const r = evaluateGhInvocation(argv, { readFileSync: () => "conteúdo limpo" });
      assert.ok(r.blocked, JSON.stringify(argv));
      assert.deepEqual(r.secrets, ["OpenRouter"], JSON.stringify(argv));
    }
  });
  it("segredo em -f/--filename (nome público do gist via stdin) bloqueia", () => {
    const r = evaluateGhInvocation(["gist", "create", "-f", OR_KEY, "-"], { stdinText: "limpo" });
    assert.ok(r.blocked);
    assert.ok(evaluateGhInvocation(["gist", "create", `--filename=${OR_KEY}`, "-"], { stdinText: "limpo" }).blocked);
  });
  it("descrição e arquivo limpos não bloqueiam (sem falso positivo)", () => {
    const r = evaluateGhInvocation(
      ["gist", "create", "-d", "notas da reunião — ghp_ é o prefixo de token", "-f", "notas.md", "-"],
      { stdinText: "texto comum" },
    );
    assert.equal(r.blocked, false);
  });
  it("a descrição não é lida como arquivo nem pede stdin", () => {
    assert.equal(requiresStdin(["gist", "create", "-d", "-", "a.txt"]), false);
    const read: string[] = [];
    collectTextsToCheck(["gist", "create", "-d", "desc.txt", "a.txt"], {
      readFileSync: (p: string) => {
        read.push(p);
        return "";
      },
    });
    assert.deepEqual(read, ["a.txt"]);
  });
  it("-f continua sendo --fill (sem valor) fora do gist: `pr create -fx` não é splitado", () => {
    assert.deepEqual(normalizeArgv(["pr", "create", "-fx"]), ["pr", "create", "-fx"]);
  });
});

describe("#9084: `gh gist rename` publica o nome novo e é inspecionado", () => {
  const clean = { readFileSync: () => "", stdinText: "" };
  it("é reconhecido como publicação", () => {
    assert.ok(isPublishingInvocation(["gist", "rename", "abc123", "a.md", "b.md"]));
    assert.ok(isPublishingInvocation(["--repo", "o/r", "gist", "rename", "abc123", "a.md", "b.md"]));
  });
  it("segredo no nome novo bloqueia; nome limpo passa", () => {
    const r = evaluateGhInvocation(["gist", "rename", "abc123", "a.md", `${OR_KEY}.md`], clean);
    assert.ok(r.blocked);
    assert.deepEqual(r.secrets, ["OpenRouter"]);
    assert.equal(evaluateGhInvocation(["gist", "rename", "abc123", "a.md", "b.md"], clean).blocked, false);
  });
});

describe("#9064: `gh gist edit` publica texto e é inspecionado", () => {
  const clean = { readFileSync: () => "conteúdo limpo", stdinText: "limpo" };
  it("é reconhecido como publicação (antes: nem inspecionado)", () => {
    assert.ok(isPublishingInvocation(["gist", "edit", "abc123", "-d", "x"]));
    assert.ok(isPublishingInvocation(["--repo", "o/r", "gist", "edit", "abc123", "-d", "x"]));
    assert.equal(isPublishingInvocation(["gist", "view", "abc123"]), false);
    assert.equal(isPublishingInvocation(["gist", "list"]), false);
  });
  it("segredo em -d/--desc bloqueia, em todas as formas de sintaxe", () => {
    for (const argv of [
      ["gist", "edit", "abc123", "-d", OR_KEY],
      ["gist", "edit", "abc123", "--desc", OR_KEY],
      ["gist", "edit", "abc123", `--desc=${OR_KEY}`],
      ["gist", "edit", "abc123", `-d${OR_KEY}`],
      ["gist", "edit", "-d", OR_KEY, "abc123"],
      ["gist", "edit", "abc123", "--desc", `--token=${OR_KEY}`],
    ]) {
      const r = evaluateGhInvocation(argv, clean);
      assert.ok(r.blocked, JSON.stringify(argv));
      assert.deepEqual(r.secrets, ["OpenRouter"], JSON.stringify(argv));
    }
  });
  it("segredo no CONTEÚDO do arquivo-fonte posicional bloqueia (e lê o arquivo certo, não o id)", () => {
    const read: string[] = [];
    const r = evaluateGhInvocation(["gist", "edit", "abc123", "-f", "notas.md", "local.md"], {
      readFileSync: (p: string) => {
        read.push(p);
        return `log: ${OR_KEY}`;
      },
    });
    assert.ok(r.blocked);
    assert.deepEqual(read, ["local.md"]);
  });
  it("arquivo-fonte `-` lê stdin", () => {
    assert.ok(requiresStdin(["gist", "edit", "abc123", "-"]));
    assert.ok(evaluateGhInvocation(["gist", "edit", "abc123", "-"], { stdinText: `x ${OR_KEY}` }).blocked);
    assert.equal(requiresStdin(["gist", "edit", "abc123", "-d", "-"]), false);
  });
  it("--add: conteúdo do arquivo e nome público são inspecionados", () => {
    for (const argv of [
      ["gist", "edit", "abc123", "--add", "novo.md"],
      ["gist", "edit", "abc123", "-a", "novo.md"],
      ["gist", "edit", "abc123", "--add=novo.md"],
      ["gist", "edit", "abc123", "-anovo.md"],
    ]) {
      const r = evaluateGhInvocation(argv, { readFileSync: (p: string) => (p === "novo.md" ? OR_KEY : "") });
      assert.ok(r.blocked, JSON.stringify(argv));
    }
    assert.ok(evaluateGhInvocation(["gist", "edit", "abc123", "--add", OR_KEY], clean).blocked);
  });
  it("segredo em -f/--filename bloqueia; --remove não vira arquivo-fonte", () => {
    assert.ok(evaluateGhInvocation(["gist", "edit", "abc123", "-f", OR_KEY, "local.md"], clean).blocked);
    const read: string[] = [];
    collectTextsToCheck(["gist", "edit", "abc123", "-r", "velho.md"], {
      readFileSync: (p: string) => {
        read.push(p);
        return "";
      },
    });
    assert.deepEqual(read, []);
  });
  const readLog = (argv: string[]) => {
    const read: string[] = [];
    collectTextsToCheck(argv, {
      readFileSync: (p: string) => {
        read.push(p);
        return "";
      },
    });
    return read;
  };
  it("`-a=PATH` / `-F=PATH`: o `=` não entra no path lido (pflag)", () => {
    assert.deepEqual(readLog(["gist", "edit", "abc123", "-a=novo.md"]), ["novo.md"]);
    assert.ok(
      evaluateGhInvocation(["gist", "edit", "abc123", "-a=novo.md"], {
        readFileSync: (p: string) => (p === "novo.md" ? OR_KEY : ""),
      }).blocked,
    );
    assert.deepEqual(readLog(["pr", "comment", "1", "-F=corpo.md"]), ["corpo.md"]);
    assert.deepEqual(readLog(["gist", "edit", "abc123", "-r=velho.md", "local.md"]), ["local.md"]);
  });
  it("posicional depois de `--` é arquivo-fonte, mesmo começando com `-`", () => {
    assert.deepEqual(readLog(["gist", "edit", "abc123", "--", "-arq.md"]), ["-arq.md"]);
    assert.deepEqual(readLog(["gist", "create", "--", "-arq.md"]), ["-arq.md"]);
  });
  it("`--add -` abre o arquivo literal `-`, não stdin", () => {
    assert.equal(requiresStdin(["gist", "edit", "abc123", "-a", "-"]), false);
    assert.deepEqual(readLog(["gist", "edit", "abc123", "-a", "-"]), ["-"]);
  });
  it("--remove com arquivo-fonte: lê só o fonte; id depois de flags não é lido", () => {
    assert.deepEqual(readLog(["gist", "edit", "abc123", "-r", "velho.md", "local.md"]), ["local.md"]);
    assert.deepEqual(readLog(["gist", "edit", "-d", "x", "abc123", "local.md"]), ["local.md"]);
    assert.deepEqual(readLog(["gist", "edit", "abc123", "--add", "novo.md", "local.md"]).sort(), ["local.md", "novo.md"]);
  });
  it("create não conhece -a: `gist create -a x.md` lê x.md como posicional", () => {
    assert.deepEqual(readLog(["gist", "create", "-a", "x.md"]), ["x.md"]);
  });
  it("edição limpa não bloqueia (sem falso positivo)", () => {
    const r = evaluateGhInvocation(
      ["gist", "edit", "abc123", "-d", "o prefixo ghp_ é de token", "-f", "notas.md", "local.md"],
      clean,
    );
    assert.equal(r.blocked, false);
  });
});

describe("#9056: token GitHub sem word boundary antes do prefixo", () => {
  it("token colado a uma letra é detectado (`-bghp_…` no texto cru, `xghp_…`)", () => {
    assert.ok(evaluateGhInvocation(["api", "x/comments", "-f", `body=-b${GH_TOKEN}`], {}).blocked);
    assert.ok(evaluateGhInvocation(["pr", "comment", "1", "--body", `token:x${GH_TOKEN}`], {}).blocked);
    assert.ok(evaluateGhInvocation(["pr", "comment", "1", "--body", `abc${GH_TOKEN}def`], {}).blocked);
  });
  it("token isolado continua detectado", () => {
    assert.deepEqual(evaluateGhInvocation(["pr", "comment", "1", "--body", `veja ${GH_TOKEN}`], {}).secrets, ["GitHub"]);
  });
  it("menção do prefixo em prosa não é falso positivo", () => {
    for (const body of [
      "O prefixo ghp_ identifica tokens clássicos; gho_ e ghs_ são OAuth/app.",
      "Use " + "github" + "_pat_ para tokens fine-grained.",
      "Renomeie a variável laghp_x e siga.",
      "Rodei o pipeline no GitHub e o graphql retornou ok.",
    ]) {
      assert.equal(evaluateGhInvocation(["pr", "comment", "1", "--body", body], {}).blocked, false, body);
    }
  });
});

describe("findRealGh (#8884)", { skip: SKIP_WIN32 }, () => {
  it("pula a si mesmo e acha o próximo `gh` no PATH", () => {
    const calls: string[] = [];
    const real = findRealGh("/self/bin:/usr/bin", "/self/bin/gh", {
      exists: (p: string) => {
        calls.push(p);
        return true;
      },
      realpath: (p: string) => (p === "/self/bin/gh" ? "/self/bin/gh" : "/usr/bin/gh"),
    });
    assert.equal(real, "/usr/bin/gh");
    assert.deepEqual(calls, ["/self/bin/gh", "/usr/bin/gh"]);
  });
  it("retorna null quando só existe o próprio wrapper no PATH", () => {
    const real = findRealGh("/self/bin", "/self/bin/gh", {
      exists: () => true,
      realpath: () => "/self/bin/gh",
    });
    assert.equal(real, null);
  });
});

// --- Ponta a ponta: spawna o script real, com um `gh` FALSO no PATH. ---

function makeFakeGhDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "gh-wrapper-test-"));
  const script = `#!/usr/bin/env node
const fs = require("node:fs");
let stdin = "";
try { stdin = fs.readFileSync(0, "utf8"); } catch {}
fs.writeFileSync(process.env.FAKE_GH_OUT, JSON.stringify({ argv: process.argv.slice(2), stdin }));
process.exit(0);
`;
  writeFakeGh(dir, script);
  return dir;
}

function runWrapper(argv: string[], opts: { input?: string } = {}) {
  const fakeDir = makeFakeGhDir();
  const outFile = join(fakeDir, "out.json");
  const res = spawnSync(process.execPath, [WRAPPER_PATH, ...argv], {
    env: fakeGhEnv(fakeDir, { FAKE_GH_OUT: outFile }),
    input: opts.input ?? "",
    encoding: "utf8",
  });
  let fakeGhInvoked: { argv: string[]; stdin: string } | null = null;
  try {
    fakeGhInvoked = JSON.parse(readFileSync(outFile, "utf8"));
  } catch {
    fakeGhInvoked = null;
  }
  return { ...res, fakeGhInvoked };
}

/**
 * `process.env` sem nenhuma variante de caixa de `PATH` (no Windows a chave é
 * `Path`; espalhar e somar `PATH` deixaria as duas no ambiente do filho).
 */
function envWithPath(pathValue: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (k.toUpperCase() !== "PATH") env[k] = v;
  }
  return { ...env, PATH: pathValue, ...extra };
}

/**
 * #11489: roda o wrapper com o PATH reduzido ao diretório do `gh` falso. O
 * wrapper precisa achar UM `gh` antes de avaliar (sai 127 sem isso), mas nenhum
 * `gh` real fica alcançável: se o bloqueio regredir, o pior caso é o `gh` falso
 * (ou um erro de spawn), nunca uma escrita no GitHub. Por isso estes casos
 * rodam também no Windows; o `/bloqueado/` no stderr distingue o bloqueio de
 * um 127 ou de uma falha de spawn.
 */
function runWrapperIsolated(argv: string[], opts: { input?: string; fakeDir?: string } = {}) {
  const fakeDir = opts.fakeDir ?? makeFakeGhDir();
  const outFile = join(fakeDir, "out.json");
  const res = spawnSync(process.execPath, [WRAPPER_PATH, ...argv], {
    env: withoutGhCredentials(envWithPath(fakeDir, { FAKE_GH_OUT: outFile })),
    input: opts.input ?? "",
    encoding: "utf8",
  });
  let fakeGhInvoked: { argv: string[]; stdin: string } | null = null;
  try {
    fakeGhInvoked = JSON.parse(readFileSync(outFile, "utf8"));
  } catch {
    fakeGhInvoked = null;
  }
  return { ...res, fakeGhInvoked };
}

describe("gh-wrapper.mjs — ponta a ponta (#8884)", () => {
  it("bloqueia --body com segredo expandido, sem chamar o gh real", () => {
    const r = runWrapperIsolated(["pr", "comment", "1", "--body", `log: ${OR_KEY}`]);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /bloqueado.*#8884/i);
    assert.equal(r.fakeGhInvoked, null, "o `gh` (falso) nunca deveria ter sido chamado");
  });

  it("bloqueia segredo vindo via stdin (--body-file -)", () => {
    const r = runWrapperIsolated(["pr", "comment", "1", "--body-file", "-"], {
      input: `via stdin: ${OR_KEY}`,
    });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /bloqueado.*#8884/i);
    assert.equal(r.fakeGhInvoked, null);
  });

  it("bloqueia segredo em arquivo real passado via --body-file", () => {
    const fakeDir = makeFakeGhDir();
    const secretFile = join(fakeDir, "body.md");
    writeFileSync(secretFile, `contexto\n${OR_KEY}\n`);
    const r = runWrapperIsolated(["issue", "comment", "1", "--body-file", secretFile], { fakeDir });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /bloqueado.*#8884/i);
    assert.equal(r.fakeGhInvoked, null);
  });

  it("repassa argv intactos pro gh real quando o texto é limpo", { skip: SKIP_WIN32 }, () => {
    const r = runWrapper(["pr", "comment", "42", "--body", "LGTM, mergeando"]);
    assert.equal(r.status, 0);
    assert.ok(r.fakeGhInvoked);
    assert.deepEqual(r.fakeGhInvoked!.argv, ["pr", "comment", "42", "--body", "LGTM, mergeando"]);
  });

  it("repassa stdin intacto pro gh real quando o texto é limpo", { skip: SKIP_WIN32 }, () => {
    const r = runWrapper(["pr", "comment", "1", "--body-file", "-"], { input: "corpo limpo via stdin" });
    assert.equal(r.status, 0);
    assert.ok(r.fakeGhInvoked);
    assert.equal(r.fakeGhInvoked!.stdin, "corpo limpo via stdin");
  });

  it("comando de leitura passa direto, sem checagem nenhuma", { skip: SKIP_WIN32 }, () => {
    const r = runWrapper(["pr", "view", "1"]);
    assert.equal(r.status, 0);
    assert.ok(r.fakeGhInvoked);
    assert.deepEqual(r.fakeGhInvoked!.argv, ["pr", "view", "1"]);
  });

  it("gh real ausente no PATH sai com 127 e mensagem clara", () => {
    const res = spawnSync(process.execPath, [WRAPPER_PATH, "pr", "view", "1"], {
      env: envWithPath("/nonexistent-dir-for-test"),
      encoding: "utf8",
    });
    assert.equal(res.status, 127);
    assert.match(res.stderr, /não achei o `gh` real/);
  });
});

// Confirma que o wrapper nunca se resolve a si mesmo como "gh real" mesmo
// quando instalado por symlink (padrão de instalação real, ver
// hermes/README.md) — sem isso o wrapper recursaria infinitamente.
describe("realpath do próprio arquivo resolve de forma estável (#8884)", () => {
  it("realpathSync do wrapper não lança", () => {
    assert.doesNotThrow(() => realpathSync(WRAPPER_PATH));
  });
});

// Regressão #8900: instalado como documentado em hermes/README.md
// (`ln -sf .../gh-wrapper.mjs ~/.local/bin/gh`), o guard de módulo principal
// comparava import.meta.url (caminho REAL, resolvido pelo Node) contra
// process.argv[1] (o caminho do SYMLINK) — nunca batia, `main()` nunca
// rodava, e o processo saía silenciosamente com exit 0 sem invocar o `gh`
// real nem imprimir nada. Estes testes invocam o wrapper PELO SYMLINK (não
// pelo caminho direto, que já era coberto acima) e confirmam que a chamada
// realmente atravessa até o `gh` falso.
describe("gh-wrapper.mjs invocado via symlink (#8900)", { skip: SKIP_WIN32 }, () => {
  function runWrapperViaSymlink(argv: string[], opts: { input?: string } = {}) {
    const fakeDir = makeFakeGhDir();
    const outFile = join(fakeDir, "out.json");
    const symlinkDir = mkdtempSync(join(tmpdir(), "gh-wrapper-symlink-"));
    const symlinkPath = join(symlinkDir, "gh");
    symlinkSync(WRAPPER_PATH, symlinkPath);
    const res = spawnSync(process.execPath, [symlinkPath, ...argv], {
      env: fakeGhEnv(fakeDir, { FAKE_GH_OUT: outFile }),
      input: opts.input ?? "",
      encoding: "utf8",
    });
    let fakeGhInvoked: { argv: string[]; stdin: string } | null = null;
    try {
      fakeGhInvoked = JSON.parse(readFileSync(outFile, "utf8"));
    } catch {
      fakeGhInvoked = null;
    }
    return { ...res, fakeGhInvoked };
  }

  it("não é mais um no-op silencioso: comando limpo atravessa até o gh falso", () => {
    const r = runWrapperViaSymlink(["pr", "comment", "42", "--body", "LGTM via symlink"]);
    assert.equal(r.status, 0);
    assert.ok(r.fakeGhInvoked, "o `gh` falso deveria ter sido invocado — antes do fix, saía 0 sem chamar nada");
    assert.deepEqual(r.fakeGhInvoked!.argv, ["pr", "comment", "42", "--body", "LGTM via symlink"]);
    assert.equal(r.stdout, "", "não deveria haver saída extra — só o repasse pro gh real");
  });

  it("segredo continua bloqueado quando invocado via symlink", () => {
    const r = runWrapperViaSymlink(["pr", "comment", "1", "--body", `log: ${OR_KEY}`]);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /bloqueado.*#8884/i);
    assert.equal(r.fakeGhInvoked, null, "o `gh` (falso) nunca deveria ter sido chamado");
  });

  it("chamada direta (não-symlink) continua funcionando como antes", () => {
    const r = runWrapper(["pr", "view", "1"]);
    assert.equal(r.status, 0);
    assert.ok(r.fakeGhInvoked);
  });
});

describe("#9150: flags curtas agrupadas e gh api gists/releases", () => {
  const files: Record<string, string> = { "secret.env": OR_KEY, "arq.txt": OR_KEY };
  const deps = { readFileSync: (p: string) => files[p] ?? "" };

  it("cluster -ab/-cb/-rb/-db/-fb com segredo bloqueia", () => {
    for (const argv of [
      ["pr", "review", "12", "-ab", OR_KEY],
      ["pr", "review", "12", "-cb", OR_KEY],
      ["pr", "review", "12", "-rb", OR_KEY],
      ["pr", "create", "-db", OR_KEY],
      ["pr", "create", `-fb${OR_KEY}`],
      ["pr", "review", "12", "-ab=" + OR_KEY],
    ]) {
      assert.equal(evaluateGhInvocation(argv, deps).blocked, true, argv.join(" "));
    }
  });

  it("cluster com corpo limpo passa", () => {
    assert.equal(evaluateGhInvocation(["pr", "review", "12", "-ab", "LGTM"], deps).blocked, false);
  });

  it("gh api gists/releases com segredo bloqueia", () => {
    assert.equal(evaluateGhInvocation(["api", "gists", "-F", "files[a][content]=@secret.env"], deps).blocked, true);
    assert.equal(evaluateGhInvocation(["api", "repos/o/r/releases", "-f", `body=${OR_KEY}`], deps).blocked, true);
  });

  it("gh release create/upload lê assets posicionais", () => {
    assert.equal(evaluateGhInvocation(["release", "create", "v1", "secret.env"], deps).blocked, true);
    assert.equal(evaluateGhInvocation(["release", "create", "v1", "secret.env#label"], deps).blocked, true);
    assert.equal(evaluateGhInvocation(["release", "upload", "v1", "arq.txt"], deps).blocked, true);
    assert.equal(evaluateGhInvocation(["release", "upload", "v1", "secret.env#x#y"], deps).blocked, true);
    assert.equal(evaluateGhInvocation(["release", "create", "v1", "-t", "titulo", "limpo.txt"], deps).blocked, false);
  });
});
