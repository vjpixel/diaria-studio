/**
 * scripts/lib/artigo-especial-descontinuado.ts (#14533)
 *
 * O Artigo Especial saiu dos níveis de apoio em 01/12/2026 (decisão do editor
 * de 30/11, #12613), junto com a sugestão de temas do Núcleo. A votação do
 * tema continua, agora para o tema do mês (Manual de Bolso e Hora Prática,
 * #14545), e por isso `voto-tema-*` NÃO passa por este guard.
 *
 * Os artigos já publicados em especial.diar.ia.br continuam acessíveis
 * (decisão do editor de 01/12/2026): `workers/artigos`, o deploy
 * (`deploy-artigos.yml`), `render-artigo-especial-html.ts` e
 * `probe-artigo-especial.ts` seguem funcionando. O que este guard desliga são
 * as ações que produzem ou divulgam um artigo NOVO para quem apoia:
 * e-mail Kit, posts no LinkedIn, box da newsletter e a projeção da tag
 * `apoio-especial`.
 *
 * Saída de emergência: `--forcar-descontinuado` (uso manual e explícito do
 * editor; nenhuma skill passa a flag).
 */

export const ARTIGO_ESPECIAL_DESCONTINUADO_DESDE = "2026-12-01";
export const ARTIGO_ESPECIAL_DESCONTINUADO_FLAG = "forcar-descontinuado";

/** Mensagem de recusa para `script`, ou `null` quando a flag de emergência veio. */
export function artigoEspecialDescontinuadoBlock(script: string, argv: readonly string[]): string | null {
  if (argv.includes(`--${ARTIGO_ESPECIAL_DESCONTINUADO_FLAG}`)) return null;
  return (
    `${script}: o Artigo Especial foi descontinuado em ${ARTIGO_ESPECIAL_DESCONTINUADO_DESDE} (#14533, #12613) ` +
    `e saiu dos níveis de apoio. Os artigos publicados seguem no ar; produção e divulgação de artigo novo estão desligadas. ` +
    `Para rodar mesmo assim (decisão explícita do editor), passe --${ARTIGO_ESPECIAL_DESCONTINUADO_FLAG}.`
  );
}

/** Encerra o processo com exit 2 quando o guard recusa. */
export function exitIfArtigoEspecialDescontinuado(script: string, argv: readonly string[]): void {
  const block = artigoEspecialDescontinuadoBlock(script, argv);
  if (block === null) return;
  process.stderr.write(`${block}\n`);
  process.exit(2);
}
