/**
 * generate-worker-tokens.ts (#2107, updated #2132, #2125)
 *
 * Gera `workers/{worker}/src/ds-tokens.generated.ts` a partir dos
 * tokens canônicos de `scripts/lib/shared/design-tokens.ts`.
 *
 * Elimina o espelho manual: nenhum Worker precisa ter cópias inline dos
 * valores do DS. Este script é a única fonte de verdade para os tokens no bundle
 * dos Workers.
 *
 * Por que o arquivo gerado é commitado? (#2125)
 * O `npm run pretest` regenera sempre antes dos testes, mas o arquivo precisa
 * estar no repo para que `wrangler deploy` funcione sem depender de Node.js em
 * tempo de build no ambiente do Cloudflare (que não tem tsx disponível no step
 * de bundle). Commitado = CI lê direto sem regenerar; wrangler deploy usa o
 * arquivo já presente. Os testes `brevo-dashboard-ds-drift.test.ts` e
 * `poll-ds-tokens.test.ts` garantem que os arquivos commitados não driftam de
 * `design-tokens.ts` nem do template aqui.
 *
 * Executado:
 *   - Automaticamente via `[build]` no wrangler.toml de cada worker (garante
 *     que deploy nunca sai com tokens stale — wrangler roda o build step antes
 *     de compilar o Worker). Passar `--out-dir workers/{worker}/src` para um
 *     destino específico.
 *   - Via `npm run pretest` (raiz) — garante que o arquivo existe antes dos
 *     testes rodarem (gera para todos os workers).
 *   - Manualmente: `npx tsx scripts/generate-worker-tokens.ts`
 *
 * O arquivo gerado tem header "GERADO — não editar" para deixar claro que
 * mudanças devem ser feitas em `scripts/lib/shared/design-tokens.ts`, não aqui.
 *
 * Flag opcional: --out-dir <dir>
 *   Gera apenas no diretório especificado (relativo ao repo root).
 *   Sem a flag: gera em TODOS os workers listados em OUT_DIRS (comportamento padrão).
 */

import { COLORS, FONTS } from "./lib/shared/design-tokens.ts";
import { writeFileSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isMainModule, refuseDryRunEntrypoint } from "./lib/cli-args.ts";
refuseDryRunEntrypoint(import.meta.url, "generate-worker-tokens.ts"); // #17821

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, "..");

// Workers que recebem ds-tokens.generated.ts. O brevo-dashboard saiu (#14613):
// desde o #13994 o render do painel mora em scripts/lib/shared/ e lê
// design-tokens.ts direto, sem importador para o arquivo gerado.
export const DEFAULT_OUT_DIRS = [
  "workers/diaria-dashboard/src",
  "workers/poll/src", // #3111: poll importava valores hardcoded inline, agora usa o mesmo codegen
];

// Suporte a --out-dir para o wrangler.toml de cada worker
const outDirFlag = (() => {
  const idx = process.argv.indexOf("--out-dir");
  return idx !== -1 ? process.argv[idx + 1] : null;
})();

const outDirs = outDirFlag ? [outDirFlag] : DEFAULT_OUT_DIRS;

/**
 * Gera o conteúdo do arquivo ds-tokens.generated.ts a partir dos tokens canônicos.
 * Exportado para uso no check de sync (test/brevo-dashboard-ds-drift.test.ts #2125).
 */
export function generateTokensContent(colors: typeof COLORS, fonts: typeof FONTS): string {
  return `/**
 * ds-tokens.generated.ts — GERADO AUTOMATICAMENTE. NÃO EDITAR.
 *
 * Gerado por scripts/generate-worker-tokens.ts (#2107) a partir de
 * scripts/lib/shared/design-tokens.ts (fonte canônica do DS diar.ia.br).
 *
 * Para atualizar tokens: editar scripts/lib/shared/design-tokens.ts e rodar:
 *   npx tsx scripts/generate-worker-tokens.ts
 * (ou simplesmente: npm test / wrangler deploy — ambos disparam o build step)
 *
 * Este arquivo é commitado intencionalmente — ver generate-worker-tokens.ts para
 * a justificativa. O check de sync em brevo-dashboard-ds-drift.test.ts garante
 * que o arquivo commitado não drifta da fonte (#2125).
 */

/**
 * Tokens de cor do DS (espelho de COLORS em design-tokens.ts).
 *
 * Exclusão intencional: ruleStrong e onInk existem em COLORS mas NÃO são
 * gerados — nenhum worker os usa. Se algum worker passar a usar um deles,
 * adicione-o no template de scripts/generate-worker-tokens.ts e regenere
 * (senão fica undefined em runtime sem erro de tipo).
 *
 * paperEmail (#2991): incluído a partir da Clarice News Dashboard, que usa
 * branco puro como fundo de "card" sobre o --paper cream (mesmo par usado
 * nos e-mails, ver COLORS.paperEmail em design-tokens.ts).
 */
export const DS_COLORS = {
  brand:      ${JSON.stringify(colors.brand)},
  ink:        ${JSON.stringify(colors.ink)},
  paper:      ${JSON.stringify(colors.paper)},
  paperAlt:   ${JSON.stringify(colors.paperAlt)},
  rule:       ${JSON.stringify(colors.rule)},
  paperEmail: ${JSON.stringify(colors.paperEmail)},
} as const;

/**
 * Tokens de fonte do DS (espelho de FONTS em design-tokens.ts).
 *
 * mono não é gerado — nenhum worker o usa hoje (mesma política de exclusão
 * intencional acima: adicione ao template quando um worker precisar).
 * serif (Georgia) incluído a partir do worker poll (#3111), que usa a fonte
 * de manchete/título nos templates HTML do jogo "É IA?".
 */
export const DS_FONTS = {
  serif: ${JSON.stringify(fonts.serif)},
  sans: ${JSON.stringify(fonts.sans)},
} as const;
`;
}

// Guard de main-module: só escreve arquivos quando executado como script (não no import).
// Sem este guard, qualquer `import { generateTokensContent }` do módulo sobrescreveria
// os arquivos gerados em disco — tornando o teste de drift auto-realizável (sempre passa).
// #2834: isMainModule() já trata process.argv[1] ausente (node --input-type=module,
// eval) como "não é main" — mesma semântica do guard manual anterior.
if (isMainModule(import.meta.url)) {
  const content = generateTokensContent(COLORS, FONTS);

  for (const outDir of outDirs) {
    const outPath = resolve(repoRoot, outDir, "ds-tokens.generated.ts");
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, content, "utf8");
    console.log(`[generate-worker-tokens] Gerado: ${outPath}`);
  }
}
