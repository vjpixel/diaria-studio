#!/usr/bin/env node
// publish-daily-findings.mjs (#16366) — abre as issues do review diário.
//
// A sessão de review não tem `gh`: devolve os achados em JSON e este script
// valida, redige e publica. O marcador `origem` e o resumo são montados aqui.
//
// Uso: node publish-daily-findings.mjs <achados.json> <cobertura> <shas-do-range>
// Stdout: relatório + última linha `RESUMO-DAILY-REVIEW: ...`.

import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { sanitizePublicText as sanitize } from "./public-text.mjs";

const PREFIX = "[daily-review]";

function defaultGh(args, input) {
  return execFileSync("gh", args, { input, encoding: "utf8", timeout: 60_000, maxBuffer: 16 * 1024 * 1024 });
}

const normalize = (title) => title.toLowerCase().replace(PREFIX, "").replace(/\s+/g, " ").trim();

/** SHA completo do range que casa com o citado (prefixo único), ou null. */
export function rangeCommit(commit, rangeShas) {
  if (!/^[0-9a-f]{7,40}$/.test(commit)) return null;
  const matches = rangeShas.filter((sha) => sha.startsWith(commit));
  return matches.length === 1 ? matches[0] : null;
}

export function findOrigin(commit, gh = defaultGh) {
  const unknown = { pr: "desconhecida", trilha: "desconhecida" };
  if (!commit) return unknown;
  try {
    const listed = JSON.parse(gh(["pr", "list", "--search", commit, "--state", "all", "--json", "number,headRefName,isCrossRepository"]));
    // #16481: PR de fork citando o commit não é a origem dele.
    const pr = listed.find((p) => p.isCrossRepository === false);
    if (!pr) return unknown;
    const prefix = String(pr.headRefName).split("/")[0];
    return { pr: String(pr.number), trilha: ["continuo", "overnight", "develop"].includes(prefix) ? prefix : "other" };
  } catch (error) {
    // #16472: sem o aviso, falha do `gh` fica igual a "PR não encontrada".
    console.error(`[daily-review] AVISO: busca da PR do commit ${commit} falhou, origem fica "desconhecida": ${String(error.message).split("\n")[0]}`);
    return unknown;
  }
}

export function publishFindings(data, coverage, rangeShas, gh = defaultGh) {
  if (!data || !Array.isArray(data.findings)) {
    throw new Error("resultado do review sem findings");
  }
  const report = [];
  const created = [];
  let failed = 0;
  let open = null;
  for (const f of data.findings) {
    const title = `${PREFIX} ${sanitize(f.title, 200).replace(PREFIX, "").replace(/\s+/g, " ").trim()}`;
    try {
      if (!["bug", "enhancement"].includes(f.type) || !/^P[0-3]$/.test(f.priority)) {
        throw new Error("tipo ou prioridade inválidos");
      }
      open ??= JSON.parse(gh(["issue", "list", "--state", "open", "--limit", "500", "--json", "number,title"]));
      const dup = open.find((i) => normalize(i.title) === normalize(title));
      if (dup) {
        report.push(`- ${title}: já aberta (#${dup.number})`);
        continue;
      }
      const commit = rangeCommit(String(f.commit), rangeShas);
      const origin = findOrigin(commit, gh);
      const body = `${sanitize(f.body, 60000)}\n\n<!-- origem: pr=${origin.pr} trilha=${origin.trilha} commit=${commit ?? "desconhecida"} -->`;
      const url = gh(["issue", "create", "--title", title, "--body-file", "-", "--label", f.type, "--label", f.priority], body).trim();
      created.push(url);
      open.push({ number: url.split("/").pop(), title });
      report.push(`- ${title}: ${url}`);
    } catch (error) {
      failed++;
      report.push(`- ${title}: FALHOU ao registrar (${String(error.message).split("\n")[0]})\n${sanitize(f.body, 2000)}`);
    }
  }
  report.push(
    `RESUMO-DAILY-REVIEW: commits=${rangeShas.length} findings=${data.findings.length} issues_criadas=${created.join(",") || "nenhuma"} issues_falharam=${failed} ${coverage}`,
  );
  return report.join("\n") + "\n";
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [file, coverage, shasFile] = process.argv.slice(2);
  const rangeShas = readFileSync(shasFile, "utf8").split("\n").filter(Boolean);
  process.stdout.write(publishFindings(JSON.parse(readFileSync(file, "utf8")), coverage, rangeShas));
}
