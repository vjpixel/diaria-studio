/**
 * Passos de `next_steps` que regeram a imagem de um destaque trocado no gate
 * da Etapa 4 (#14955) — fonte única para `swap-destaque.ts`,
 * `swap-destaques.ts` e `promote-to-destaque.ts`.
 *
 * Antes do #14955 os três mandavam rodar só o `image-generate.ts` do 2:1. A
 * troca tira `04-d{N}-4x5-nativo.jpg` da posição (backup forense), então sem
 * a geração nativa 4:5 o `gen-social-card-4x5.ts` cai no fallback e recorta o
 * card 4:5 da arte 2:1 (sujeito cortado, figuras pela metade, edição 261207).
 *
 * Mesma sequência da cascata §4d.1a passo d e do `stage-3-run.ts`: o 2:1
 * primeiro, depois `--ratio 4x5 --force` encadeado (`&&`) com o card, para o
 * card compor só depois de o nativo novo sair com exit 0 (#14081). O 2:1 roda
 * antes e sozinho, então não precisa de `--keep-4x5-nativo` (#14036: essa flag
 * só existe para o 2:1 rodar em paralelo com o 4:5).
 *
 * @pure
 */
export function destaqueImageGenSteps(editionDir: string, position: number): string[] {
  const dir = editionDir.replace(/\/+$/, "");
  const d = `d${position}`;
  const gen = `npx tsx scripts/image-generate.ts --editorial ${dir}/_internal/02-${d}-prompt.md --out-dir ${dir}/ --destaque ${d}`;
  return [
    `Escrever _internal/02-${d}-prompt.md e gerar a imagem 2:1: ${gen}`,
    `Depois do 2:1 com exit 0: gerar a arte nativa 4:5 e compor o card 4:5 dela, num comando só — ${gen} --ratio 4x5 --force && npx tsx scripts/gen-social-card-4x5.ts --edition-dir ${dir}/ --destaque ${d} (#14955: sem isto não existe 04-${d}-4x5-nativo.jpg e o card 4:5 sai recortado da 2:1)`,
  ];
}

/**
 * Passo de `next_steps` que refaz o `image-crop-reviewer` depois de gerar a
 * arte e o card novos do destaque trocado (#14966) — fonte única para
 * `swap-destaque.ts`, `promote-to-destaque.ts` e `swap-destaques.ts` (#14974).
 * O parecer antigo em `04-crop-review.json` descreve a imagem que saiu da
 * posição; sem a re-revisão o `d{N}:4x5` novo chega ao gate sem crop conferido.
 *
 * Aceita várias posições (troca em lote, #14974): a descoberta é completa e
 * cobre todos os cards de uma vez, então o lote gera UM passo só, citando
 * cada `d{N}:4x5` novo, nunca um passo por slot.
 *
 * Vai DEPOIS de `destaqueImageGenSteps` (o card 4:5 precisa existir) e ANTES
 * do `gen-carousel-cards.ts`/`upload-images-public.ts` (#14981): o plano
 * `--estilo-regen-plan` regera 2:1, nativa 4:5 e card mas não re-sobe nada, então
 * com o crop depois do upload a arte rejeitada ficava em `06-public-images.json`.
 *
 * @pure
 */
export function destaqueCropReviewStep(editionDir: string, position: number | readonly number[]): string {
  const dir = editionDir.replace(/\/+$/, "");
  const positions = typeof position === "number" ? [position] : position;
  const cards = positions.map((p) => `d${p}:4x5`).join(", ");
  const novo = positions.length > 1 ? "novos" : "novo";
  return `Refazer image-crop-reviewer após gerar o card novo: descoberta completa run-image-crop-reviewer.ts --edition-dir ${dir}/ (inclui ${cards} ${novo} e a arte 2:1); dispatch image-crop-reviewer com TODOS os pairs/out_path retornados; persistir com npx tsx scripts/run-image-crop-reviewer.ts --edition-dir ${dir}/ --input-json ${dir}/_internal/04-crop-review.json (out_path da descoberta; nunca reutilizar o parecer antigo); seguir o plano --estilo-regen-plan do §4d.1a.`;
}
