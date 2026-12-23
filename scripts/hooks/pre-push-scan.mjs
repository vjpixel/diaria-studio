// scripts/hooks/pre-push-scan.mjs (#16378)
//
// Corpo do pre-push: passa a mensagem e as linhas ADICIONADAS de cada commit
// (e a mensagem de tag anotada, #16473) que sai pelo mesmo `findSecrets` do guard de texto publicado (padrões de
// provedor + valores do `.env`). Falha do git ou `.env` ilegível recusa o
// push. Escape consciente: `git push --no-verify`.
//
// #16425: também recusa linha adicionada com e-mail fora da allowlist e arquivo
// novo que é artefato de execução (`scripts/lib/pii-diff-check.mjs`). Os dois
// olham commit a commit: o que um commit põe e o seguinte tira já fica público.

import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { findSecrets } from "../../.claude/hooks/lib/secret-patterns.mjs";
import { loadEnvSecrets } from "../../.claude/hooks/lib/env-secrets.mjs";
import {
  addStructuralExemptions,
  countDisallowedEmailLines,
  extractEmailsSet,
  isRuntimeArtifactPath,
  parseNameStatus,
} from "../lib/pii-diff-check.mjs";

const ZERO = /^0+$/;
const COMMIT = "\u0001commit ";
const PATCH = "\u0001patch";
export const MESSAGE_LABEL = "(mensagem do commit)";
export const TAG_LABEL = "(mensagem da tag)";
export const UNKNOWN_FILE_LABEL = "(arquivo desconhecido)";
export const PII_NAME = "e-mail fora da allowlist";
export const ARTIFACT_NAME = "artefato de execução";
// com `--text`, bytes de binário casam a forma de e-mail por acaso
const BINARY_RE = /\.(png|jpe?g|gif|webp|avif|ico|pdf|woff2?|eot|ttf|otf|wav|mp3|mp4|mov|webm|zip|gz)$/i;

function runGit(args, cwd) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`git ${args.includes("log") ? "log" : args[0]} falhou: ${(r.stderr || r.error?.message || "").trim()}`);
  return r.stdout;
}

/**
 * Pedaços `{ commit, file, text }` do log: mensagem e linhas ADICIONADAS (o que
 * foi removido não trava o push). `+++` só é cabeçalho antes do primeiro `@@`;
 * dentro do hunk, linha que começa com `++` é conteúdo. No formato combinado
 * (`--diff-merges=cc`) cada pai tem sua coluna de prefixo.
 *
 * Invariante: linha adicionada que o parser não souber atribuir a um arquivo é
 * checada mesmo assim (sob `UNKNOWN_FILE_LABEL`), nunca descartada.
 */
export function addedChunks(log) {
  const chunks = [];
  let commit = "";
  let chunk = null;
  let mode = "message";
  let columns = 1;
  const open = (file) => {
    chunk = { commit, file, lines: [] };
    chunks.push(chunk);
  };
  for (const line of log.split("\n")) {
    if (line.startsWith(COMMIT)) {
      commit = line.slice(COMMIT.length).trim();
      mode = "message";
      open(MESSAGE_LABEL);
      continue;
    }
    if (mode === "message") {
      if (line === PATCH) {
        mode = "header";
        chunk = null;
      } else {
        if (!chunk) open(MESSAGE_LABEL);
        chunk.lines.push(line);
      }
      continue;
    }
    // qualquer `diff --` abre arquivo; o regex só tira o nome (sem casar, vale a linha crua)
    if (line.startsWith("diff --")) {
      mode = "header";
      open(line.match(/^diff --(?:git a\/.*? b\/|cc |combined )(.*)$/)?.[1] ?? line);
      continue;
    }
    const hunk = line.match(/^(@{2,}) /);
    if (hunk) {
      mode = "hunk";
      columns = hunk[1].length - 1;
      continue;
    }
    let added;
    if (mode === "hunk") {
      if (line.slice(0, columns).includes("+")) added = line.slice(columns);
    } else if (line.startsWith("+") && !/^\+\+\+ (?:"?[ab]\/|\/dev\/null)/.test(line)) {
      added = line.slice(1); // `+` antes de qualquer `@@` que não é o cabeçalho `+++`
    }
    if (added === undefined) continue;
    if (!chunk) open(UNKNOWN_FILE_LABEL);
    // NUL fora: com `--text`, arquivo UTF-16 chega intercalado de NUL
    chunk.lines.push(added.replaceAll("\0", ""));
  }
  return chunks.map(({ commit: c, file, lines }) => ({ commit: c, file, text: lines.join("\n") }));
}

/** Todo o texto que o push acrescenta. */
export function addedText(log) {
  return addedChunks(log)
    .map((c) => c.text)
    .join("\n");
}

// `--raw` traz o status de cada arquivo na mesma chamada do patch
const LOG_FORMAT = ["--format=%x01commit %H%n%B%n%x01patch", "--raw", "-p"];

/** `git log` das mudanças; git sem `remerge` (< 2.35) cai para `cc` com aviso. */
function logPatches(range, cwd, git, warn) {
  const args = (merges) => [
    // a config do usuário não muda o formato que o parser lê
    "-c",
    "core.quotePath=false",
    "-c",
    "diff.noprefix=false",
    "log",
    "--src-prefix=a/",
    "--dst-prefix=b/",
    "--no-color",
    "--no-ext-diff",
    "--no-textconv",
    "--text",
    ...LOG_FORMAT,
    `--diff-merges=${merges}`,
    ...range,
    "--",
  ];
  try {
    return git(args("remerge"), cwd);
  } catch (err) {
    if (!/remerge|diff-merges/i.test(String(err?.message))) throw err;
    warn("pre-push (#16378): este git não tem --diff-merges=remerge (< 2.35); merges checados com --diff-merges=cc.");
    return git(args("cc"), cwd);
  }
}

/** Arquivos novos (ou destino de rename) que são artefato de execução. */
function artifactFindings(log) {
  const out = [];
  let commit = "";
  let inPatch = false; // mensagem de commit não é lida como status
  for (const line of log.split("\n")) {
    if (line.startsWith(COMMIT)) {
      commit = line.slice(COMMIT.length).trim();
      inPatch = false;
      continue;
    }
    if (line === PATCH) inPatch = true;
    const raw = inPatch ? line.match(/^:+[^\t]* ([AR][A-Z0-9]*\t.*)$/) : null;
    if (!raw) continue;
    for (const { path } of parseNameStatus(raw[1])) {
      if (isRuntimeArtifactPath(path)) out.push({ kind: "artifact", name: ARTIFACT_NAME, commit, file: path });
    }
  }
  return out;
}

/**
 * E-mails que o arquivo já tinha em algum pai do commit (inclui o lado do
 * master num merge), mais os das isenções estruturais (#9414). Sem leitura
 * possível, nada é isento.
 */
function exemptEmails(commit, file, cwd, git) {
  const read = (args) => {
    try {
      return git(args, cwd);
    } catch {
      return null; // arquivo novo, sem pai, ou clone raso
    }
  };
  const exempt = new Set();
  const [, ...parents] = (read(["rev-list", "--parents", "-n", "1", commit]) ?? "").trim().split(/\s+/);
  for (const parent of parents) {
    for (const e of extractEmailsSet(read(["show", `${parent}:${file}`]) ?? "")) exempt.add(e);
  }
  const structural = addStructuralExemptions(new Map(), [file], commit, cwd, (args) => read(args));
  for (const e of structural.get(file) ?? []) exempt.add(e);
  return exempt;
}

/** Linhas adicionadas com e-mail não permitido (a mensagem do commit fica fora). */
function piiFindings(chunk, cwd, git) {
  const { commit, file, text } = chunk;
  if (file === MESSAGE_LABEL || BINARY_RE.test(file) || !text.includes("@")) return [];
  const lines = text.split("\n");
  if (countDisallowedEmailLines(lines) === 0) return []; // sem consultar os pais à toa
  const count = countDisallowedEmailLines(lines, exemptEmails(commit, file, cwd, git));
  return count === 0 ? [] : [{ kind: "pii", name: PII_NAME, commit, file, count }];
}

/** #16473: conteúdo da tag anotada e das tags aninhadas nela (`git log` não mostra). */
function tagObjects(sha, cwd, git) {
  const out = [];
  for (let next = sha; next; ) {
    if (git(["cat-file", "-t", next], cwd).trim() !== "tag") break;
    if (out.length >= 10) throw new Error(`mais de 10 tags aninhadas a partir de ${sha}`);
    const text = git(["cat-file", "tag", next], cwd);
    out.push({ sha: next, text });
    next = text.match(/^object ([0-9a-f]+)/)?.[1];
  }
  return out;
}

/** Achados `{ name, commit, file, kind? }` (sem `kind` = segredo) nos commits descritos pelo stdin do pre-push. */
export function scanPush(stdin, { remote = "origin", cwd, envSecrets = [], git = runGit, warn = console.error } = {}) {
  const found = new Map();
  // push para URL: não há refs de rastreio com esse nome, vale qualquer remoto
  const remotes = remote && !/[\\/:]/.test(remote) ? `--remotes=${remote}` : "--remotes";
  for (const line of stdin.split("\n")) {
    const [localRef, localSha, remoteRef, remoteSha] = line.trim().split(/\s+/);
    if (!localRef || !localSha || ZERO.test(localSha)) continue; // deleção
    // commit já publicado em algum ref do remoto (master trazido por merge) fica de fora
    const range = [localSha, "--not", remotes];
    if (remoteSha && !ZERO.test(remoteSha)) {
      try {
        git(["cat-file", "-e", `${remoteSha}^{commit}`], cwd);
        range.splice(2, 0, remoteSha);
      } catch {
        // sha do remoto desconhecido aqui: ficam só os refs remotos
      }
    }
    if (localRef.startsWith("refs/tags/") || remoteRef?.startsWith("refs/tags/")) {
      for (const tag of tagObjects(localSha, cwd, git)) {
        for (const name of findSecrets(tag.text, envSecrets)) {
          found.set(`${name}\0${tag.sha}`, { name, commit: tag.sha, file: TAG_LABEL });
        }
      }
    }
    const add = (f) => found.set(`${f.name}\0${f.commit}\0${f.file}`, f);
    const diffs = logPatches(range, cwd, git, warn);
    for (const chunk of addedChunks(diffs)) {
      for (const name of findSecrets(chunk.text, envSecrets)) add({ name, commit: chunk.commit, file: chunk.file });
      piiFindings(chunk, cwd, git).forEach(add);
    }
    artifactFindings(diffs).forEach(add);
  }
  return [...found.values()];
}

/** Corpo do hook: devolve o exit code. */
export function runPrePush(stdin, { remote, url, cwd, envFiles, git, log = console.error } = {}) {
  let found;
  try {
    const unreadable = [];
    const envSecrets = loadEnvSecrets(envFiles, { onUnreadable: (f) => unreadable.push(f) });
    if (unreadable.length > 0) {
      log(
        `pre-push (#16378): push recusado, não li ${unreadable.join(", ")} e sem ele os valores do .env não são checados. ` +
          "Feche o programa que segura o arquivo (ou corrija a permissão) e rode o push de novo.",
      );
      return 1;
    }
    // git passa a URL nos dois argumentos quando o push não usa remoto nomeado
    found = scanPush(stdin, { remote: remote === url ? null : remote, cwd, envSecrets, git, warn: log });
  } catch (err) {
    log(`pre-push (#16378): push recusado, não consegui checar os commits: ${err?.message ?? err}`);
    log(
      "Próximo passo: rode `git fetch` e o push de novo. Se persistir, confira o erro acima; " +
        "`git push --no-verify` pula a checagem, só depois de conferir os commits à mão.",
    );
    return 1;
  }
  if (found.length === 0) return 0;
  const secrets = found.filter((f) => !f.kind);
  const others = found.filter((f) => f.kind);
  const list = (items) => {
    for (const f of items) log(`  commit ${f.commit.slice(0, 10) || "?"}, ${f.file}: ${f.name}`);
  };
  if (secrets.length > 0) {
    log("pre-push (#16378): push recusado, os commits parecem carregar segredo (o repositório é público):");
    list(secrets);
    log("Tire o valor dos commits (não basta um commit novo por cima) e rode o push de novo.");
    log("Se a chave já saiu daqui (outro remoto, PR, comentário, log), revogue-a no provedor.");
  }
  if (others.length > 0) {
    // nunca imprime o endereço
    log("pre-push (#16425): push recusado, dado pessoal ou artefato de execução nos commits (o repositório é público):");
    list(others);
    log("Tire a linha ou o arquivo dos commits (não basta um commit novo por cima); endereço fictício: use example.com.");
  }
  log("Falso positivo: git push --no-verify.");
  return 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let raw = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (c) => (raw += c));
  process.stdin.on("end", () => {
    process.exitCode = runPrePush(raw, { remote: process.argv[2], url: process.argv[3] });
  });
}
