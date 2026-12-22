/**
 * scripts/lib/write-files-verified.ts (#9173)
 *
 * Escrita VERIFICADA de um lote de arquivos de CONTEÚDO (JSON/MD) dentro de
 * `data/` — pasta sincronizada pelo Google Drive. Irmão, para conteúdo, do
 * `stageAndWriteVerified` de `reorder-destaques.ts` (#5564/#8679), que cobre
 * o caso de RENOMEAR arquivos existentes (imagens, prompts). Mesmos
 * princípios, aplicados a "gravar este texto neste path":
 *
 *   1. Snapshot do conteúdo ATUAL de cada destino (ou "ausente") em memória,
 *      antes de qualquer escrita — base do rollback.
 *   2. Escrita DIRETA no destino (sem nome temporário + rename dentro da
 *      pasta sincronizada: rename é delete+create para o sync client e abre
 *      janela de resolução de conflito) + checagem imediata de existência.
 *   3. Passada FINAL de verificação depois de TODAS as escritas — relê cada
 *      arquivo e compara byte a byte com o esperado. Pega a "reversão
 *      pós-hoc" (#5564): um arquivo que passou na checagem imediata mas foi
 *      revertido pelo provedor enquanto os demais eram gravados.
 *   4. Falha em qualquer ponto → rollback best-effort do lote inteiro para o
 *      snapshot do passo 1 (arquivo que não existia antes é removido) e o
 *      erro original é relançado — nunca deixa o lote meio-gravado em
 *      silêncio (ex: `01-approved.json` com o destaque novo e `02-reviewed.md`
 *      ainda com o antigo).
 *
 * Residual (o mesmo aceito em `reorder-destaques.ts`): uma reversão que o
 * provedor aplique DEPOIS que o processo retornou não é detectável aqui.
 */
import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { basename } from "node:path";

export interface VerifiedWrite {
  /** Caminho final do arquivo. */
  path: string;
  /** Conteúdo completo a gravar (utf8). */
  content: string;
}

/** Funções de fs injetáveis para teste. */
export interface WriteFilesVerifiedDeps {
  existsSync: (path: string) => boolean;
  readFileSync: (path: string) => Buffer;
  writeFileSync: (path: string, data: Buffer) => void;
  unlinkSync: (path: string) => void;
}

const defaultDeps: WriteFilesVerifiedDeps = {
  existsSync,
  readFileSync: (p) => readFileSync(p),
  writeFileSync: (p, d) => writeFileSync(p, d),
  unlinkSync,
};

/**
 * Grava `writes` com verificação pós-escrita e rollback do lote em falha.
 * `label` prefixa as mensagens de erro (nome do script chamador).
 *
 * @throws Error quando alguma escrita some/diverge; o lote é revertido antes.
 */
export function writeFilesVerified(
  writes: VerifiedWrite[],
  label: string,
  deps: WriteFilesVerifiedDeps = defaultDeps,
): void {
  if (writes.length === 0) return;

  // Passo 1: snapshot.
  const entries = writes.map((w) => ({
    path: w.path,
    expected: Buffer.from(w.content, "utf8"),
    original: deps.existsSync(w.path) ? deps.readFileSync(w.path) : null,
  }));

  // Quantas entradas chegaram a ser tocadas (inclui a que pode ter lançado no
  // meio) — o rollback só reescreve essas, nunca as que nem foram gravadas.
  let touched = 0;
  try {
    // Passo 2: escrita direta + checagem imediata (fail-fast com mensagem
    // específica; o passo 3 re-checa tudo de qualquer forma).
    for (const e of entries) {
      touched++;
      deps.writeFileSync(e.path, e.expected);
      if (!deps.existsSync(e.path)) {
        throw new Error(
          `${label}: escrita de ${basename(e.path)} retornou sem erro mas o arquivo não existe ` +
            `no disco logo depois. Provável conflito de sync do Drive (bisync do 300 / Drive for desktop) descartando a escrita (#9173).`,
        );
      }
    }
    // Passo 3: verificação final do lote inteiro.
    for (const e of entries) {
      const actual = deps.existsSync(e.path) ? deps.readFileSync(e.path) : null;
      if (actual === null || !actual.equals(e.expected)) {
        throw new Error(
          `${label}: ${basename(e.path)} não bate com o conteúdo esperado na verificação final ` +
            `(reversão pós-hoc do sync, #5564/#9173). Reexecute depois de confirmar que o ` +
            `sync do Drive terminou.`,
        );
      }
    }
  } catch (err) {
    // Passo 4: rollback best-effort para o snapshot, só das entradas tocadas.
    // Falha de restauração nunca mascara o erro original, mas é ANEXADA a ele
    // — o chamador precisa saber que o lote pode ter ficado meio-gravado.
    const notRestored: string[] = [];
    for (const e of entries.slice(0, touched)) {
      try {
        if (e.original === null) {
          if (deps.existsSync(e.path)) deps.unlinkSync(e.path);
        } else {
          deps.writeFileSync(e.path, e.original);
        }
      } catch (rbErr) {
        notRestored.push(`${basename(e.path)} (${(rbErr as Error).message})`);
      }
    }
    const base = err instanceof Error ? err : new Error(String(err));
    base.message +=
      notRestored.length === 0
        ? " Lote revertido ao estado anterior."
        : ` ROLLBACK INCOMPLETO — não restaurados: ${notRestored.join("; ")}. Conferir à mão.`;
    throw base;
  }
}

/**
 * #9320: `writeFilesVerified` só reverte o LOTE de texto. Em reorder/promote,
 * imagens e prompts já foram renomeados para a ordem nova ANTES do lote
 * (#5087) e não entram no rollback — a mensagem "Lote revertido" sozinha
 * levava o operador a reexecutar o mesmo `--order` e permutar as imagens uma
 * 2ª vez. Anexa ao erro quais renames ficaram aplicados.
 */
export function annotateRenamesNotReverted(
  err: unknown,
  renamed: ReadonlyArray<{ from: string; to: string }>,
): Error {
  const base = err instanceof Error ? err : new Error(String(err));
  if (renamed.length === 0) return base;
  const list = renamed.map((r) => `${basename(r.from)}→${basename(r.to)}`).join(", ");
  base.message +=
    ` ATENÇÃO: imagens/prompts JÁ renomeados para a ordem nova NÃO foram revertidos ` +
    `(${list}). NÃO reexecute o mesmo comando — isso permutaria as imagens uma 2ª vez; ` +
    `desfaça os renames à mão ou reexecute com a ordem que leva o estado atual ao alvo.`;
  return base;
}
