/**
 * skip-use-melhor-post.ts (#14956) — partes puras do comando que omite o 4º
 * post social (USE MELHOR, `## um`) de UMA edição. O I/O mora no CLI
 * `scripts/skip-use-melhor-post.ts`; aqui ficam os nomes, a decisão de no-op e
 * os próximos passos, testáveis sem disco.
 */

/**
 * Slides do carrossel do 4º post na raiz da edição — mesmo nome de
 * `useMelhorSlideFilename` (`04-um-carousel-{slot}-4x5.jpg`); a sincronia é
 * travada em `test/skip-use-melhor-post-14956.test.ts`.
 */
const CAROUSEL_FILE_RE = /^04-um-carousel-(?:cover|p\d+|cta)-4x5\.jpg$/i;

/** Pure: dos nomes de arquivo da raiz da edição, os slides do carrossel do 4º post (ordenados). */
export function listUseMelhorCarouselFiles(filenames: readonly string[]): string[] {
  return filenames.filter((f) => CAROUSEL_FILE_RE.test(f)).sort();
}

/** Pure: nome da pasta de backup em `_internal/_forensic/` (UTC, sem `:`). */
export function skipUseMelhorForensicDirName(now: Date): string {
  const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
  return `skip-use-melhor-${stamp}`;
}

export interface SkipUseMelhorSnapshot {
  /** `editor_off: true` já gravado em `_internal/use-melhor-post.json`. */
  editorOff: boolean;
  /** Blocos `## um` em `03-social.md` (`# Social` + `# Curto`). */
  umSections: number;
  /** Chaves `um_carousel_*` em `06-public-images.json`. */
  umImageKeys: number;
  /** Arquivos `04-um-carousel-*-4x5.jpg` na raiz da edição. */
  carouselFiles: number;
  /** `_internal/.use-melhor-carousel-hash.json` presente. */
  hasStamp: boolean;
  /** `_internal/use-melhor-refresh-pending.json` presente. */
  hasPending: boolean;
}

/** Pure: nada a fazer — omissão já completa (rodar de novo não cria backup nem mexe em nada). */
export function isUseMelhorSkipNoop(s: SkipUseMelhorSnapshot): boolean {
  return s.editorOff && s.umSections === 0 && s.umImageKeys === 0 && s.carouselFiles === 0 && !s.hasStamp && !s.hasPending;
}

/** Pure: próximos passos impressos depois da omissão (o preview social fica defasado). */
export function skipUseMelhorNextSteps(editionDir: string): string[] {
  const dir = editionDir.replace(/\/+$/, "");
  return [
    `Re-renderizar o preview social: npx tsx scripts/render-social-html.ts --md ${dir}/03-social.md --out ${dir}/_internal/social-preview.html --images ${dir}/06-public-images.json`,
    "Re-servir/republicar o preview como no passo 6.9 do gate 4 (orchestrator-stage-4-gate.md).",
    `Para desfazer: npx tsx scripts/refresh-use-melhor-post.ts --edition-dir ${dir}/ --on (re-seleciona o item; reescrever ## um, humanizar e regerar o carrossel).`,
  ];
}
