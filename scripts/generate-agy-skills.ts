#!/usr/bin/env -S npx tsx
/**
 * generate-agy-skills.ts (#17571) — gera `.agents/skills/{nome}-agy/SKILL.md` a
 * partir das skills do Claude Code. A skill gerada aponta para o
 * playbook original em vez de copiá-lo, então as duas não divergem.
 *
 * Uso: npx tsx scripts/generate-agy-skills.ts [--check]
 *   --check: não grava; exit 1 se algum arquivo estiver defasado, se faltar
 *   versão `-agy` de alguma skill ou se sobrar skill gerada sem entrada em
 *   `agy-skills.json` (roda na CI por teste).
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { applyCliAction, isMainModule } from "./lib/cli-args.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * `scripts/agy-skills.json`: pasta das skills de origem e, por skill portada, a
 * lista de trechos próprios do `agy`, que vencem o playbook. `source` troca o
 * caminho da origem quando ela mora fora do repo; aí a `description` vem junto,
 * para o arquivo gerado não depender da máquina. `description` sozinha serve para
 * a skill que no `agy` faz menos do que a original promete.
 */
interface AgySkill { notes: string[]; source?: string; description?: string }
const CONFIG = JSON.parse(readFileSync(join(ROOT, "scripts", "agy-skills.json"), "utf8")) as { sourceDir: string; skills: Record<string, AgySkill> };
export const AGY_SKILLS = CONFIG.skills;

const MARKER = "<!-- Gerado por scripts/generate-agy-skills.ts. Não editar à mão. -->";

export function descriptionOf(skillMd: string): string {
  const m = skillMd.replace(/\r\n/g, "\n").match(/^---\n([\s\S]*?)\n---/);
  const d = m?.[1].match(/^description:\s*(.+)$/m)?.[1].trim();
  if (!d) throw new Error("skill sem description de uma linha");
  return d.replace(/^(["'])(.*)\1$/, "$2");
}

/** Skill que só o editor inicia. O `agy` 1.6.7 usa o mesmo campo nas skills embutidas, embora a documentação não o liste. */
export function isManualOnly(skillMd: string): boolean {
  const m = skillMd.replace(/\r\n/g, "\n").match(/^---\n([\s\S]*?)\n---/);
  return /^disable-model-invocation:\s*true\s*$/m.test(m?.[1] ?? "");
}

export function renderAgySkill(name: string, source: string, rawDescription: string, notes: readonly string[], manualOnly = false): string {
  // Só as skills portadas ganham sufixo: comando sem versão `-agy` continua sendo do Claude Code.
  // E-mail entre parênteses sai: o guard de higiene (#6753) barra endereço em arquivo novo, e o playbook original já o tem.
  // Só sai o parêntese feito de e-mails; sobrando algum, falha aqui em vez de na abertura da PR.
  const description = rawDescription
    .replace(/\s*\((?:[`\s,]|e\s|[\w.+-]+@[\w-]+\.[\w.-]+)+\)/g, "")
    // Barra no meio de um caminho de arquivo não é comando.
    .replace(/(?<![\w.-])\/(diaria-[a-z0-9-]+)/g, (all, s) => (s in AGY_SKILLS ? `/${s}-agy` : all));
  if (/[\w.+-]+@[\w-]+\.[a-z]/i.test(description)) throw new Error(`${name}: description com e-mail; reescreva em scripts/agy-skills.json`);
  return `---
name: ${name}-agy
description: ${JSON.stringify(description)}
${manualOnly ? "disable-model-invocation: true\n" : ""}---

${MARKER}

# ${name}-agy

Versão de \`${name}\` para o Antigravity.

1. Leia \`.agents/rules/diaria.md\` e aplique as trocas de ferramenta dele em tudo o que segue.
2. Leia \`${source}\` inteiro e execute-o com os argumentos recebidos. \`$1\`, \`$2\` e \`$ARGUMENTS\` são esses argumentos, na ordem. Cada leitura devolve no máximo 800 linhas ou 45 KB: continue de onde parou até o fim do arquivo.
3. Leia os outros arquivos só quando o playbook mandar.

Onde o playbook e esta lista divergirem, vale a lista:

${notes.map((n) => `- ${n}`).join("\n")}
`;
}

export function agySkillFiles(root: string): { path: string; content: string }[] {
  return Object.entries(AGY_SKILLS).map(([name, skill]) => {
    const source = skill.source ?? `${CONFIG.sourceDir}/${name}/SKILL.md`;
    const original = skill.source ? "" : readFileSync(join(root, source), "utf8");
    const description = skill.description ?? descriptionOf(original);
    return { path: join(root, ".agents", "skills", `${name}-agy`, "SKILL.md"), content: renderAgySkill(name, source, description, skill.notes, isManualOnly(original)) };
  });
}

/** Skills do Claude Code sem versão `-agy` (#18135). */
export function missingAgySkills(root: string): string[] {
  const dir = join(root, CONFIG.sourceDir);
  return readdirSync(dir).filter((n) => existsSync(join(dir, n, "SKILL.md")) && !(n in AGY_SKILLS));
}

export function staleAgySkills(root: string): string[] {
  return agySkillFiles(root)
    .filter((f) => !existsSync(f.path) || readFileSync(f.path, "utf8").replace(/\r\n/g, "\n") !== f.content)
    .map((f) => f.path);
}

/** Skills geradas que saíram do config. Sem o marcador (escrita à mão) não conta. */
export function orphanAgySkills(root: string): string[] {
  const dir = join(root, ".agents", "skills");
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((n) => !(n.endsWith("-agy") && n.slice(0, -4) in AGY_SKILLS))
    .map((n) => join(dir, n, "SKILL.md"))
    .filter((p) => existsSync(p) && readFileSync(p, "utf8").includes(MARKER));
}

function main(): number {
  const cli = applyCliAction(process.argv.slice(2), { script: "scripts/generate-agy-skills.ts", booleans: ["check"] });
  if (cli !== null) return cli;
  if (process.argv.includes("--check")) {
    const stale = staleAgySkills(ROOT);
    for (const p of stale) console.error(`defasado: ${p}`);
    if (stale.length) console.error("Rode: npx tsx scripts/generate-agy-skills.ts");
    const missing = missingAgySkills(ROOT);
    for (const n of missing) console.error(`sem versão -agy (acrescente a entrada em scripts/agy-skills.json): ${n}`);
    const orphans = orphanAgySkills(ROOT);
    for (const p of orphans) console.error(`órfã (apague a pasta ou volte a entrada em scripts/agy-skills.json): ${p}`);
    return stale.length || missing.length || orphans.length ? 1 : 0;
  }
  for (const f of agySkillFiles(ROOT)) {
    mkdirSync(dirname(f.path), { recursive: true });
    writeFileSync(f.path, f.content);
    console.log(f.path);
  }
  return 0;
}

if (isMainModule(import.meta.url)) process.exitCode = main();
