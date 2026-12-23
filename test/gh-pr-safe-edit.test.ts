/**
 * test/gh-pr-safe-edit.test.ts (#6292)
 *
 * `gh pr edit --body`/`--add-label` falha em silêncio (exit 0, sem mudar
 * nada) — ver docstring de `scripts/lib/gh-pr-safe-edit.ts`. Este módulo
 * substitui esses call sites por REST (`gh api -X PATCH`/`POST`) + releitura
 * pós-escrita. Nenhum teste aqui chama `gh`/rede real — `GhRunFn` é sempre
 * um stub em memória, mesmo padrão de `test/wait-until-sync.test.ts`/
 * `test/alarm-issues.test.ts`.
 */
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  addPrLabelsRest,
  checkBodyCitesIssues,
  checkPrHeadMatchesLocal,
  classifyMismatch,
  compareHeadWithLocal,
  headMismatchError,
  issuesFromBranch,
  issuesMissingFromBody,
  parseIssuesFlag,
  resolveExpectedIssues,
  setPrBodyRest,
  VERIFY_BODY_READ_ONLY_NOTICE,
  verifyBodyConflictError,
  bodyFileAddLabelConflictError,
  editPrLabelsRest,
  parseLabelFlags,
  removePrLabelsRest,
  type GhRunFn,
} from "../scripts/lib/gh-pr-safe-edit.ts";
import { parseArgs } from "../scripts/lib/cli-args.ts";
import { spawnGhSync, type GhSpawnResult } from "../scripts/lib/shared/gh-run.ts";
import { FAKE_GH_SKIP_WIN32, fakeGhEnv, writeFakeGh } from "./_helpers/fake-gh.ts";

function ok(stdout = ""): GhSpawnResult {
  return { status: 0, stdout, stderr: "" };
}
function fail(stderr = "erro"): GhSpawnResult {
  return { status: 1, stdout: "", stderr };
}

describe("setPrBodyRest (#6292)", () => {
  it("usa gh api PATCH (nunca `pr edit`) e confirma via releitura", () => {
    const calls: string[][] = [];
    let storedBody = "corpo antigo";
    const run: GhRunFn = (args, _cwd, input) => {
      calls.push(args);
      if (args[0] === "api" && args[1] === "-X" && args[2] === "PATCH") {
        storedBody = JSON.parse(input!).body;
        return ok();
      }
      if (args[0] === "pr" && args[1] === "view") {
        return ok(`${storedBody}\n`);
      }
      throw new Error(`comando inesperado: ${args.join(" ")}`);
    };

    const result = setPrBodyRest(42, "Closes #100\n\nnovo corpo", "/repo", run);
    assert.equal(result.ok, true);
    assert.equal(storedBody, "Closes #100\n\nnovo corpo");
    assert.ok(
      calls.every((c) => !(c[0] === "pr" && c[1] === "edit")),
      "nunca deve chamar `gh pr edit`",
    );
  });

  it("corpo acima de 32 KB atravessa stdin com argv limitado como no Windows (#14106)", () => {
    const body = 'Closes #14106\n' + 'á "texto" \\ caminho\n'.repeat(3000);
    assert.ok(body.length > 32 * 1024);
    let stored = "";
    const run: GhRunFn = (args, _cwd, input) => {
      // Simula CreateProcess: o processo nem sobe se argv exceder o limite.
      if (args.join(" ").length >= 32767) return { status: null, stdout: "", stderr: "" };
      if (args[0] === "api") {
        assert.deepEqual(args.slice(-2), ["--input", "-"]);
        assert.ok(!args.some((arg) => arg.includes(body)));
        stored = JSON.parse(input!).body;
        return ok();
      }
      return ok(`${stored}\n`);
    };
    assert.deepEqual(setPrBodyRest(14104, body, "/repo", run), { ok: true });
    assert.equal(stored, body);
  });

  it("falha sem saída informa tamanho do corpo (#14106)", () => {
    const result = setPrBodyRest(14104, "á".repeat(36000), "/repo", () => ({
      status: null, stdout: "", stderr: "",
    }));
    assert.equal(result.ok, false);
    assert.match(result.error!, /sem saída.*36000 chars.*72000 bytes UTF-8/);
  });

  it("wrapper entrega JSON pelo stdin ao processo filho (#14106)", () => {
    const input = JSON.stringify({ body: "á".repeat(36000) });
    const result = spawnGhSync(
      ["-e", "process.stdin.setEncoding('utf8'); process.stdin.pipe(process.stdout)"],
      process.cwd(), undefined, process.execPath, input,
    );
    assert.equal(result.status, 0);
    assert.equal(result.stdout, input);
  });

  it("reproduz o bug #6292: PATCH sai 0 mas o corpo não mudou — falha alto, nunca reporta sucesso", () => {
    // Simula exatamente o modo de falha medido ao vivo: a escrita "funciona"
    // (exit 0) mas o servidor não aplicou a mudança — a única defesa é a
    // releitura pós-escrita.
    const run: GhRunFn = (args) => {
      if (args[0] === "api") return ok(); // PATCH reporta sucesso...
      if (args[0] === "pr" && args[1] === "view") return ok("corpo antigo inalterado\n"); // ...mas nada mudou
      throw new Error(`comando inesperado: ${args.join(" ")}`);
    };

    const result = setPrBodyRest(6290, "Closes #6186 (corrigido pra REFS)", "/repo", run);
    assert.equal(result.ok, false);
    assert.match(result.error ?? "", /NÃO bate com o esperado/);
  });

  it("gh api PATCH com exit != 0 — falha alto com o stderr original", () => {
    const run: GhRunFn = () => fail("HTTP 422: validation failed");
    const result = setPrBodyRest(1, "x", "/repo", run);
    assert.equal(result.ok, false);
    assert.match(result.error ?? "", /HTTP 422/);
  });

  it("releitura pós-escrita falhando (gh pr view quebrado) também é reportado como erro, não sucesso", () => {
    const run: GhRunFn = (args) => (args[0] === "api" ? ok() : fail("rate limited"));
    const result = setPrBodyRest(1, "x", "/repo", run);
    assert.equal(result.ok, false);
    assert.match(result.error ?? "", /releitura pós-escrita falhou/);
  });
});

describe("addPrLabelsRest (#6292)", () => {
  it("usa gh api POST (nunca `pr edit --add-label`) e confirma via releitura", () => {
    const calls: string[][] = [];
    let labels: string[] = [];
    const run: GhRunFn = (args) => {
      calls.push(args);
      if (args[0] === "api" && args[1] === "-X" && args[2] === "POST") {
        labels = args.filter((a) => a.startsWith("labels[]=")).map((a) => a.slice("labels[]=".length));
        return ok();
      }
      if (args[0] === "pr" && args[1] === "view") {
        return ok(labels.map((l) => `${l}\n`).join(""));
      }
      throw new Error(`comando inesperado: ${args.join(" ")}`);
    };

    const result = addPrLabelsRest(6257, ["no-regression-test"], "/repo", run);
    assert.equal(result.ok, true);
    assert.deepEqual(labels, ["no-regression-test"]);
    assert.ok(
      calls.every((c) => !(c[0] === "pr" && c[1] === "edit")),
      "nunca deve chamar `gh pr edit`",
    );
  });

  it("reproduz o bug #6292 pra labels: POST sai 0 mas a label não aplicou — falha alto", () => {
    // Cenário medido ao vivo: `gh pr edit 6257 --add-label no-regression-test`
    // saiu 0 e `gh pr view 6257 --json labels` voltou `[]`.
    const run: GhRunFn = (args) => (args[0] === "api" ? ok() : ok(""));
    const result = addPrLabelsRest(6257, ["no-regression-test"], "/repo", run);
    assert.equal(result.ok, false);
    assert.match(result.error ?? "", /não apareceram na releitura/);
  });

  it("lista vazia é no-op — nunca chama gh", () => {
    let called = false;
    const run: GhRunFn = () => {
      called = true;
      return ok();
    };
    const result = addPrLabelsRest(1, [], "/repo", run);
    assert.equal(result.ok, true);
    assert.equal(called, false);
  });

  it("labels parcialmente aplicadas (1 de 2) — falha alto nomeando a que faltou", () => {
    const run: GhRunFn = (args) => (args[0] === "api" ? ok() : ok("a\n"));
    const result = addPrLabelsRest(1, ["a", "b"], "/repo", run);
    assert.equal(result.ok, false);
    assert.match(result.error ?? "", /\bb\b/);
  });
});

// ─── #10698: corpo de PR cruzado entre implementadores ────────────────────

describe("issuesFromBranch (#10698)", () => {
  it("extrai o número das convenções das trilhas autônomas", () => {
    assert.deepEqual(issuesFromBranch("overnight/fix-10643-kit-eventos"), [10643]);
    assert.deepEqual(issuesFromBranch("develop/fix-5700"), [5700]);
    assert.deepEqual(issuesFromBranch("develop/blast-4242"), [4242]);
    assert.deepEqual(issuesFromBranch("continuo/fix-8123-slug"), [8123]);
    assert.deepEqual(issuesFromBranch("feat-77"), [77]);
  });

  it("branch de lote não carrega número", () => {
    assert.deepEqual(issuesFromBranch("overnight/batch-overnight-dispatch"), []);
    assert.deepEqual(issuesFromBranch("master"), []);
  });

  it("não casa prefixo que só termina em fix (`hotfix-N`)", () => {
    assert.deepEqual(issuesFromBranch("overnight/hotfix-123"), []);
  });
});

describe("issuesMissingFromBody (#10698)", () => {
  it("aceita Closes/fixes/Resolves e REFS", () => {
    const body = "Closes #10\nfixes #11\nResolves #12\nREFS #13, NÃO CLOSES (parcial)";
    assert.deepEqual(issuesMissingFromBody(body, [10, 11, 12, 13]), []);
  });

  it("menção solta não conta como marcador", () => {
    assert.deepEqual(issuesMissingFromBody("ver #10 e #11", [10, 11]), [10, 11]);
  });

  it("boundary de dígito: `#7788` não satisfaz `#77`", () => {
    assert.deepEqual(issuesMissingFromBody("Closes #7788", [77]), [77]);
  });
});

describe("checkBodyCitesIssues — cenário real do #10698", () => {
  it("corpo da PR vizinha (sobrescrito no arquivo de nome comum) é recusado", () => {
    // A PR da issue 10640 recebeu, pelo arquivo temporário compartilhado, o
    // corpo escrito por outro implementador para a issue 10641.
    const crossed = "Closes #10641\n\nCorpo de outra PR";
    const r = checkBodyCitesIssues(crossed, issuesFromBranch("overnight/fix-10640-algo"));
    assert.equal(r.ok, false);
    assert.match(r.error ?? "", /#10640/);
  });

  it("corpo certo passa", () => {
    assert.equal(checkBodyCitesIssues("Closes #10640", [10640]).ok, true);
  });

  it("lista vazia de issues (lote sem --issues) não recusa", () => {
    assert.equal(checkBodyCitesIssues("qualquer coisa", []).ok, true);
  });
});

describe("resolveExpectedIssues (#10698)", () => {
  it("--issues explícito vence e não consulta gh", () => {
    const run: GhRunFn = () => {
      throw new Error("não devia chamar gh");
    };
    assert.deepEqual(resolveExpectedIssues(1, [5, 6], "/repo", run), { ok: true, issues: [5, 6] });
  });

  it("sem --issues, lê a branch da PR", () => {
    const run: GhRunFn = (args) => {
      assert.deepEqual(args.slice(0, 4), ["pr", "view", "9", "--json"]);
      return ok("overnight/fix-321-slug\n");
    };
    assert.deepEqual(resolveExpectedIssues(9, null, "/repo", run), {
      ok: true,
      issues: [321],
      branch: "overnight/fix-321-slug",
    });
  });

  it("falha de consulta é erro (fail-closed), nunca lista vazia", () => {
    const r = resolveExpectedIssues(9, null, "/repo", () => fail("rate limit"));
    assert.equal(r.ok, false);
  });
});

describe("parseIssuesFlag (#10698)", () => {
  it("aceita lista com ou sem #", () => {
    assert.deepEqual(parseIssuesFlag("10698,#10699"), [10698, 10699]);
    assert.equal(parseIssuesFlag(undefined), null);
    assert.throws(() => parseIssuesFlag("abc"));
  });
});

describe("#10618 fatia 4 (review B) — PR de outro repo da allowlist", () => {
  const DESIGN = "vjpixel/diaria-design";

  it("setPrBodyRest com repo: PATCH em repos/{repo}/pulls/N e releitura com -R (nunca o PR do cwd)", () => {
    const calls: string[][] = [];
    let stored = "";
    const run: GhRunFn = (args, _cwd, input) => {
      calls.push(args);
      if (args[0] === "api") {
        stored = JSON.parse(input!).body;
        return ok();
      }
      return ok(`${stored}\n`);
    };
    assert.equal(setPrBodyRest(23, "Closes #21", "/repo", run, DESIGN).ok, true);
    assert.ok(calls[0].includes(`repos/${DESIGN}/pulls/23`));
    assert.ok(!calls.some((c) => c.some((a) => a.includes("{owner}"))), "sem placeholder do cwd");
    assert.deepEqual(calls[1].slice(calls[1].indexOf("-R"), calls[1].indexOf("-R") + 2), ["-R", DESIGN]);
  });

  it("addPrLabelsRest com repo: POST em repos/{repo}/issues/N/labels e releitura com -R", () => {
    const calls: string[][] = [];
    const run: GhRunFn = (args) => {
      calls.push(args);
      return args[0] === "api" ? ok() : ok("no-regression-test\n");
    };
    assert.equal(addPrLabelsRest(23, ["no-regression-test"], "/repo", run, DESIGN).ok, true);
    assert.ok(calls[0].includes(`repos/${DESIGN}/issues/23/labels`));
    assert.ok(calls[1].includes("-R") && calls[1].includes(DESIGN));
  });

  it("resolveExpectedIssues com repo: lê a branch do PR no repo dado", () => {
    const calls: string[][] = [];
    const r = resolveExpectedIssues(23, null, "/repo", (args) => {
      calls.push(args);
      return ok("develop/fix-21-x\n");
    }, DESIGN);
    assert.deepEqual(r, { ok: true, issues: [21], branch: "develop/fix-21-x" });
    assert.ok(calls[0].includes("-R") && calls[0].includes(DESIGN));
  });

  it("sem repo: comportamento de sempre (placeholder do cwd, sem -R)", () => {
    const calls: string[][] = [];
    const run: GhRunFn = (args) => {
      calls.push(args);
      return args[0] === "api" ? ok() : ok("x\n");
    };
    setPrBodyRest(23, "x", "/repo", run);
    assert.ok(calls[0].includes("repos/{owner}/{repo}/pulls/23"));
    assert.ok(!calls[1].includes("-R"));
  });
});

// ─── #11566: HEAD da PR = HEAD local ────────────────────────────────────
//
// Cenário real (/diaria-develop 261029): `develop/fix-11467` sobrou no remoto
// da PR #11480 (squash sem --delete-branch). A 2ª PR reaproveitou o nome, o
// push foi recusado (non-fast-forward) e o `gh pr create` abriu a #11528 em
// cima do commit ANTIGO `24cef52`. O corpo citava a issue certa, então a
// conferência do #10698 sozinha passava.
describe("compareHeadWithLocal (#11566)", () => {
  it("mesma branch, commit diferente → mismatch", () => {
    assert.deepEqual(
      compareHeadWithLocal({ branch: "develop/fix-11467", oid: "24cef52aaa" }, { branch: "develop/fix-11467", oid: "f00dbabe11" }),
      { status: "mismatch", branch: "develop/fix-11467", prOid: "24cef52aaa", localOid: "f00dbabe11" },
    );
  });

  it("mesma branch e commit (case-insensitive) → match", () => {
    assert.equal(compareHeadWithLocal({ branch: "b", oid: "ABC" }, { branch: "b", oid: "abc" }).status, "match");
  });

  it("checkout em outra branch → other-branch (não é o checkout da PR)", () => {
    assert.equal(compareHeadWithLocal({ branch: "b", oid: "1" }, { branch: "master", oid: "2" }).status, "other-branch");
  });
});

describe("checkPrHeadMatchesLocal (#11566) — com git real", () => {
  const dirs: string[] = [];
  after(() => {
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  });

  function repoWithTwoCommits(branch: string): { dir: string; old: string; head: string } {
    const dir = mkdtempSync(join(tmpdir(), "safe-edit-11566-"));
    dirs.push(dir);
    const git = (...args: string[]) => {
      const r = spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...args], {
        cwd: dir,
        encoding: "utf8",
      });
      assert.equal(r.status, 0, r.stderr);
      return r.stdout.trim();
    };
    git("init", "-q", "-b", branch);
    writeFileSync(join(dir, "a.txt"), "1");
    git("add", "a.txt");
    git("commit", "-q", "-m", "antigo");
    const old = git("rev-parse", "HEAD");
    writeFileSync(join(dir, "a.txt"), "2");
    git("commit", "-q", "-am", "novo");
    return { dir, old, head: git("rev-parse", "HEAD") };
  }

  it("PR num commit DIVERGENTE (branch sobrada, cenário da #11566) → mismatch diverged, mensagem de renomear", () => {
    const { dir, old } = repoWithTwoCommits("develop/fix-11467");
    // Commit irmão do `novo` a partir do `antigo`: fica fora da linha do HEAD,
    // como o commit da PR mergeada que sobrou no remoto.
    const git = (...args: string[]) => {
      const r = spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...args], {
        cwd: dir,
        encoding: "utf8",
      });
      assert.equal(r.status, 0, r.stderr);
      return r.stdout.trim();
    };
    git("checkout", "-q", "-b", "sobra", old);
    writeFileSync(join(dir, "a.txt"), "sobra");
    git("commit", "-q", "-am", "sobra");
    const stale = git("rev-parse", "HEAD");
    git("checkout", "-q", "develop/fix-11467");
    const head = git("rev-parse", "HEAD");
    const calls: string[][] = [];
    const r = checkPrHeadMatchesLocal(11528, "/repo", dir, (args) => {
      calls.push(args);
      return ok(`develop/fix-11467 ${stale}\n`);
    });
    assert.ok(r.ok);
    assert.deepEqual(r.check, { status: "mismatch", branch: "develop/fix-11467", prOid: stale, localOid: head, relation: "diverged" });
    assert.ok(calls[0].includes("headRefName,headRefOid"));
    assert.ok(r.check.status === "mismatch");
    const msg = headMismatchError(11528, r.check);
    assert.match(msg, /PR #11528/);
    assert.match(msg, /non-fast-forward/);
    assert.match(msg, /#11566/);
    assert.match(msg, /sufixo -2/);
  });

  it("PR num ancestral do HEAD local → mismatch ahead, mensagem manda dar push (não renomear)", () => {
    const { dir, old, head } = repoWithTwoCommits("develop/fix-11467");
    const r = checkPrHeadMatchesLocal(11528, "/repo", dir, () => ok(`develop/fix-11467 ${old}\n`));
    assert.ok(r.ok);
    assert.deepEqual(r.check, { status: "mismatch", branch: "develop/fix-11467", prOid: old, localOid: head, relation: "ahead" });
    assert.ok(r.check.status === "mismatch");
    const msg = headMismatchError(11528, r.check);
    assert.match(msg, /falta push/);
    assert.match(msg, /git push origin develop\/fix-11467/);
    assert.doesNotMatch(msg, /sufixo -2/);
  });

  // Review do #11584 (P2): depois de `gh-pr-update-branch.ts` com `updated`, o
  // checkout local fica ATRÁS do headRefOid. Antes saía `mismatch` (exit 1) com
  // o conselho errado de fechar a PR.
  it("HEAD local ancestral do da PR (checkout atrás) → local-behind, não mismatch", () => {
    const { dir, old, head } = repoWithTwoCommits("overnight/fix-11566-x");
    const r0 = spawnSync("git", ["reset", "-q", "--hard", old], { cwd: dir, encoding: "utf8" });
    assert.equal(r0.status, 0, r0.stderr);
    const r = checkPrHeadMatchesLocal(11584, "/repo", dir, () => ok(`overnight/fix-11566-x ${head}\n`));
    assert.deepEqual(r, { ok: true, check: { status: "local-behind", branch: "overnight/fix-11566-x", prOid: head, localOid: old } });
  });

  it("objeto da PR ausente localmente e fetch falha → mismatch unknown (segue erro)", () => {
    const { dir, head } = repoWithTwoCommits("overnight/fix-2-x");
    const ghost = "0123456789abcdef0123456789abcdef01234567";
    const r = checkPrHeadMatchesLocal(2, "/repo", dir, () => ok(`overnight/fix-2-x ${ghost}\n`));
    assert.ok(r.ok);
    assert.deepEqual(r.check, { status: "mismatch", branch: "overnight/fix-2-x", prOid: ghost, localOid: head, relation: "unknown" });
  });

  it("objeto ausente: faz fetch da branch e reclassifica (local-behind)", () => {
    const calls: string[][] = [];
    let fetched = false;
    const check = classifyMismatch(
      { status: "mismatch", branch: "b", prOid: "p", localOid: "l" },
      "/dir",
      (args) => {
        calls.push(args);
        if (args[0] === "fetch") {
          fetched = true;
          return ok("");
        }
        if (!fetched) return { status: 128, stdout: "", stderr: "fatal: Not a valid commit name p" };
        return args[2] === "l" ? ok("") : { status: 1, stdout: "", stderr: "" };
      },
    );
    assert.deepEqual(check, { status: "local-behind", branch: "b", prOid: "p", localOid: "l" });
    assert.deepEqual(calls[1], ["fetch", "--quiet", "origin", "b"]);
  });

  it("PR no commit atual → match", () => {
    const { dir, head } = repoWithTwoCommits("overnight/fix-1-x");
    const r = checkPrHeadMatchesLocal(1, "/repo", dir, () => ok(`overnight/fix-1-x ${head}\n`));
    assert.deepEqual(r, { ok: true, check: { status: "match", oid: head } });
  });

  it("diretório fora do git → no-local-checkout, sem consultar o gh", () => {
    const dir = mkdtempSync(join(tmpdir(), "safe-edit-11566-nogit-"));
    dirs.push(dir);
    const r = checkPrHeadMatchesLocal(1, "/repo", dir, () => {
      throw new Error("não devia chamar gh");
    });
    assert.ok(r.ok);
    assert.equal(r.check.status, "no-local-checkout");
  });

  it("falha do gh é erro (fail-closed); PR de outro repo vai com -R", () => {
    const { dir } = repoWithTwoCommits("develop/fix-21-x");
    const calls: string[][] = [];
    const r = checkPrHeadMatchesLocal(
      23,
      "/repo",
      dir,
      (args) => {
        calls.push(args);
        return fail("rate limit");
      },
      undefined,
      "vjpixel/diaria-design",
    );
    assert.equal(r.ok, false);
    assert.ok(calls[0].includes("-R") && calls[0].includes("vjpixel/diaria-design"));
  });
});

// #11930: `--verify-body` só confere; combinado com texto novo a edição sumia
// em silêncio (rodada 261102b, PR #11915: `removal-declaration:` "editada"
// com `--verify-body`, exit 0, corpo intocado).
describe("--verify-body não grava (#11930)", () => {
  // cwd do spawn = raiz do repo (o `--import tsx` resolve pelo cwd).
  const SCRIPT = "scripts/lib/gh-pr-safe-edit.ts";
  const tmp = mkdtempSync(join(tmpdir(), "safe-edit-11930-"));
  after(() => rmSync(tmp, { recursive: true, force: true }));
  // `gh` falso primeiro no PATH via helper do #11487 (sonda + credencial
  // neutralizada + delimitador da plataforma): registra a chamada e falha —
  // nenhum teste aqui alcança o GitHub de verdade. A sonda responde antes da
  // linha que grava o log, então não conta como chamada.
  const binDir = join(tmp, "bin");
  const ghLog = join(tmp, "gh-calls.log");
  mkdirSync(binDir, { recursive: true });
  writeFakeGh(binDir, `#!/bin/sh\necho "$@" >> "${ghLog}"\necho "gh falso" >&2\nexit 1\n`);
  const bodyFile = join(tmp, "body.md");
  writeFileSync(bodyFile, "Closes #11930\n\nremoval-declaration: x\n");

  // Lazy: a sonda roda na 1ª chamada, nunca no carregamento (no Windows os
  // testes de CLI são pulados e a sonda nem chega a rodar).
  let cliEnv: NodeJS.ProcessEnv | undefined;
  function runCli(args: string[]) {
    cliEnv ??= fakeGhEnv(binDir);
    rmSync(ghLog, { force: true });
    const r = spawnSync(process.execPath, ["--import", "tsx", SCRIPT, ...args], {
      encoding: "utf8",
      env: cliEnv,
    });
    return { ...r, ghCalled: existsSync(ghLog) };
  }

  it("CLI --body-file envia corpo grande por stdin (#14106)", { skip: FAKE_GH_SKIP_WIN32 }, () => {
    const largeBin = join(tmp, "large-bin");
    mkdirSync(largeBin);
    const largeBody = "Closes #14106\n" + "texto ".repeat(7000);
    const largeFile = join(tmp, "large-body.md");
    const payload = join(tmp, "payload.json");
    writeFileSync(largeFile, largeBody);
    writeFakeGh(largeBin, `#!/bin/sh
if [ "$1" = "api" ]; then
  [ "$5" = "--input" ] && [ "$6" = "-" ] || exit 2
  cat > "${payload}"
else
  cat "${largeFile}"
  printf '\\n'
fi
`);
    const result = spawnSync(process.execPath, ["--import", "tsx", SCRIPT,
      "--pr", "14104", "--issues", "14106", "--body-file", largeFile], {
      encoding: "utf8", env: fakeGhEnv(largeBin),
    });
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.deepEqual(JSON.parse(result.stdout), { ok: true });
    assert.equal(JSON.parse(readFileSync(payload, "utf8")).body, largeBody);
  });

  it("helper puro: --verify-body + --body-file / --body é conflito; cada um sozinho não", () => {
    assert.match(verifyBodyConflictError({ "body-file": "x.md" }, new Set(["verify-body"]))!, /NÃO grava.*--body-file/);
    assert.match(verifyBodyConflictError({ body: "texto" }, new Set(["verify-body"]))!, /--body\b/);
    assert.match(verifyBodyConflictError({}, new Set(["verify-body", "body"]))!, /--body/);
    assert.match(verifyBodyConflictError({ "add-label": "x" }, new Set(["verify-body"]))!, /NÃO grava.*--add-label/);
    assert.equal(verifyBodyConflictError({}, new Set(["verify-body"])), null);
    assert.equal(verifyBodyConflictError({ "body-file": "x.md" }, new Set()), null);
  });

  it("CLI: --verify-body --body-file sai 1 com mensagem clara, sem chamar o gh", { skip: FAKE_GH_SKIP_WIN32 }, () => {
    for (const args of [
      ["--pr", "11915", "--verify-body", "--body-file", bodyFile],
      ["--pr", "11915", "--body-file", bodyFile, "--verify-body"],
      ["--pr", "11915", "--verify-body", "--body", "removal-declaration: x"],
      ["--pr", "11915", "--verify-body", "--add-label", "x"],
      ["--pr", "11915", "--add-label", "x", "--verify-body"],
    ]) {
      const r = runCli(args);
      assert.equal(r.status, 1, `${args.join(" ")}: ${r.stderr}`);
      assert.match(r.stderr, /--verify-body só confere o corpo atual da PR e NÃO grava/);
      assert.equal(r.ghCalled, false, `não devia chamar o gh: ${args.join(" ")}`);
    }
  });

  // #11937: o ramo --body-file retornava antes do --add-label — corpo gravado,
  // exit 0, label descartada em silêncio. Agora o par é recusado antes do gh.
  it("helper puro: --body-file/--body + --add-label é conflito; cada um sozinho não (#11937)", () => {
    assert.match(bodyFileAddLabelConflictError({ "body-file": "x.md", "add-label": "a" }, new Set())!, /--body-file e --add-label.*#11937/);
    assert.match(bodyFileAddLabelConflictError({ body: "t", "add-label": "a" }, new Set())!, /--body e --add-label/);
    assert.match(bodyFileAddLabelConflictError({ "body-file": "x.md" }, new Set(["add-label"]))!, /--add-label/);
    assert.equal(bodyFileAddLabelConflictError({ "body-file": "x.md" }, new Set()), null);
    assert.equal(bodyFileAddLabelConflictError({ "add-label": "a" }, new Set()), null);
  });

  it("CLI: --body-file + --add-label sai 1 sem chamar o gh, nas duas ordens (#11937)", { skip: FAKE_GH_SKIP_WIN32 }, () => {
    for (const args of [
      ["--pr", "11936", "--body-file", bodyFile, "--add-label", "no-regression-test"],
      ["--pr", "11936", "--add-label", "no-regression-test", "--body-file", bodyFile],
    ]) {
      const r = runCli(args);
      assert.equal(r.status, 1, `${args.join(" ")}: ${r.stderr}`);
      assert.match(r.stderr, /--body-file e --add-label não combinam/);
      assert.equal(r.ghCalled, false, `não devia chamar o gh: ${args.join(" ")}`);
    }
  });

  it("CLI: --verify-body sozinho avisa em stderr que não grava", { skip: FAKE_GH_SKIP_WIN32 }, () => {
    const r = runCli(["--pr", "11915", "--verify-body", "--issues", "11930"]);
    assert.ok(r.stderr.includes(VERIFY_BODY_READ_ONLY_NOTICE), r.stderr);
    // o gh falso falha → o helper segue fail-closed (exit 1), mas o aviso já saiu.
    assert.equal(r.status, 1);
  });
});

describe("removePrLabelsRest (#16341)", () => {
  /** gh em memória: `labels` é o estado da PR; DELETE só tira se `deleteWorks`. */
  function fakePr(initial: string[], { deleteWorks = true, exists = true } = {}) {
    let labels = [...initial];
    const calls: string[][] = [];
    const run: GhRunFn = (args) => {
      calls.push(args);
      if (!exists) return fail("gh: Not Found (HTTP 404)");
      if (args[0] === "pr") return ok(labels.map((l) => `${l}\n`).join(""));
      if (args[2] === "POST") {
        labels.push(...args.filter((a) => a.startsWith("labels[]=")).map((a) => a.slice("labels[]=".length)));
        return ok("[]");
      }
      if (!deleteWorks) return fail("gh: Forbidden (HTTP 403)");
      const name = decodeURIComponent(args[3].split("/labels/")[1]);
      labels = labels.filter((l) => l !== name);
      return ok("[]");
    };
    const deletes = () => calls.filter((c) => c[2] === "DELETE").map((c) => c[3]);
    return { run, calls, deletes, labels: () => labels };
  }

  it("DELETE por REST com nome codificado, confirma via releitura, nunca `pr edit`", () => {
    const pr = fakePr(["editorial-signoff:approved", "a label/x", "bug"]);
    const r = removePrLabelsRest(7, ["editorial-signoff:approved", "a label/x"], "/repo", pr.run);
    assert.deepEqual(r, { ok: true });
    assert.deepEqual(pr.deletes(), [
      "repos/{owner}/{repo}/issues/7/labels/editorial-signoff%3Aapproved",
      "repos/{owner}/{repo}/issues/7/labels/a%20label%2Fx",
    ]);
    assert.deepEqual(pr.labels(), ["bug"]);
    assert.ok(pr.calls.every((c) => !(c[0] === "pr" && c[1] === "edit")));
  });

  it("label que continua na releitura → ok:false com o erro do DELETE", () => {
    const pr = fakePr(["retido-para-editor"], { deleteWorks: false });
    const r = removePrLabelsRest(7, ["retido-para-editor"], "/repo", pr.run);
    assert.equal(r.ok, false);
    assert.match(r.error ?? "", /continuam.*retido-para-editor.*HTTP 403/);
  });

  it("DELETE com status 0 mas label ainda lá → ok:false", () => {
    const run: GhRunFn = (args) => (args[0] === "pr" ? ok("retido-para-editor\n") : ok("[]"));
    assert.equal(removePrLabelsRest(7, ["retido-para-editor"], "/repo", run).ok, false);
  });

  it("label ausente → sucesso sem DELETE", () => {
    const pr = fakePr(["bug"]);
    assert.deepEqual(removePrLabelsRest(7, ["retido-para-editor"], "/repo", pr.run), { ok: true });
    assert.deepEqual(pr.deletes(), []);
  });

  it("404 do DELETE com a label já removida por outro (corrida) → sucesso", () => {
    let reads = 0;
    const run: GhRunFn = (args) =>
      args[0] === "pr" ? ok(reads++ === 0 ? "bug\n" : "") : fail("gh: Label does not exist (HTTP 404)");
    assert.deepEqual(removePrLabelsRest(7, ["bug"], "/repo", run), { ok: true });
  });

  it("PR/repo inexistente é erro, sem DELETE", () => {
    const pr = fakePr([], { exists: false });
    const r = removePrLabelsRest(999999, ["bug"], "/repo", pr.run);
    assert.equal(r.ok, false);
    assert.match(r.error ?? "", /nada foi removido.*404/);
    assert.deepEqual(pr.deletes(), []);
  });

  it("releitura pós-DELETE que falha → ok:false", () => {
    let reads = 0;
    const run: GhRunFn = (args) => (args[0] !== "pr" ? ok("[]") : reads++ === 0 ? ok("bug\n") : fail("rede"));
    assert.match(removePrLabelsRest(7, ["bug"], "/repo", run).error ?? "", /releitura pós-escrita falhou: rede/);
  });

  it("--repo vai no path do DELETE e nas leituras", () => {
    const pr = fakePr(["bug"]);
    removePrLabelsRest(7, ["bug"], "/repo", pr.run, "vjpixel/diaria-design");
    assert.deepEqual(pr.deletes(), ["repos/vjpixel/diaria-design/issues/7/labels/bug"]);
    assert.ok(pr.calls.filter((c) => c[0] === "pr").every((c) => c.join(" ").includes("-R vjpixel/diaria-design")));
  });

  it("add + remove na mesma chamada executam os dois", () => {
    const pr = fakePr(["retido-para-editor"]);
    const r = editPrLabelsRest(7, { add: ["bug"], remove: ["retido-para-editor"] }, "/repo", pr.run);
    assert.deepEqual(r, { ok: true });
    assert.deepEqual(pr.labels(), ["bug"]);
  });

  it("add que falha diz que o remove não rodou", () => {
    const run: GhRunFn = () => fail("boom");
    const r = editPrLabelsRest(7, { add: ["a"], remove: ["b"] }, "/repo", run);
    assert.match(r.error ?? "", /boom.*--remove-label \(b\) NÃO foi executado/);
  });

  it("parseLabelFlags recusa o que seria descartado em silêncio", () => {
    const parse = (argv: string[]) => {
      const { values, flags } = parseArgs(argv);
      return parseLabelFlags(argv, values, flags);
    };
    assert.deepEqual(parse(["--add-label", "a,b", "--remove-label", "c"]), { add: ["a", "b"], remove: ["c"] });
    for (const argv of [
      ["--add-label", "a", "--remove-label"],
      ["--remove-label", ","],
      ["--remove-label", "a", "--remove-label", "b"],
      ["--remove-label=a", "--remove-label", "b"],
      ["--add-label", "Bug", "--remove-label", "bug"],
    ]) {
      assert.ok("error" in parse(argv), argv.join(" "));
    }
  });

  it("--remove-label não combina com --body-file nem --verify-body", () => {
    assert.match(bodyFileAddLabelConflictError({ "body-file": "x.md", "remove-label": "a" }, new Set())!, /--body-file e --remove-label/);
    assert.match(verifyBodyConflictError({ "remove-label": "a" }, new Set(["verify-body"]))!, /--remove-label/);
  });
});
