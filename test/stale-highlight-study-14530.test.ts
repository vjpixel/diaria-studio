import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { staleRepeatHits, demoteStaleDateHighlights } from '../scripts/lib/stale-date-demotion.ts';
import { findStaleHighlightRepeats } from '../scripts/lib/stale-highlight.ts';
import { checkStaleHighlightRepeat } from '../scripts/lib/invariant-checks/stage-4.ts';

// Source summary from 261201; deliberately does not name SaferNet or deepfake.
const article = {
  url: 'https://www.cnnbrasil.com.br/educacao/estudo-revela-que-1-em-cada-8-meninos-ja-criou-nudes-falsos-com-ia/',
  title: 'Estudo revela que 1 em cada 8 meninos já criou nudes falsos com IA',
  summary: 'Pesquisa com 679 jovens identificou circulação de imagens íntimas falsas em escolas de 11 estados; apenas 19% dos entrevistados acreditam que a instituição saberia lidar com um caso',
};
const past = {
  label: 'D2', highlight: true, aammdd: '261127',
  title: 'Deepfake sexual: 12,4% dos meninos admitem ter feito',
  url: 'https://www.cnnbrasil.com.br/economia/money/inteligencia-artificial/criminosos-criam-uma-deepfake-sexual-por-minuto-indica-projecao/',
  summary: 'Segundo estudo da SaferNet Brasil. Dos 679 jovens ouvidos, 42,6% apontaram esses bots. O levantamento mapeou 222 vítimas em 17 episódios em escolas de 11 estados.',
};

test('#14530: new URL/headline of same study is demoted before writing, with reason', () => {
  const highlights = [1, 2, 3, 4].map(rank => ({ rank, score: 88 - rank, bucket: 'radar', article: rank === 1 ? article : { title: `Outro ${rank}`, url: `https://example.com/${rank}` } }));
  const hits = staleRepeatHits(highlights, [past], '261201');
  assert.equal(hits.get(article.url)?.repeat?.kind, 'study');
  const result = demoteStaleDateHighlights(highlights, hits);
  assert.equal(result.demoted.length, 1);
  assert.equal(result.demoted[0].repeat?.matched_edition, '261127');
  assert.ok(result.highlights.slice(0, 3).every(h => h.article.url !== article.url));
});

test('#14530: final repeated highlight blocks gate 4 using published body, without past markdown', () => {
  const root = mkdtempSync(join(tmpdir(), 'study-14530-'));
  try {
    for (const [edition, item] of [['261127', past], ['261201', article]] as const) {
      const dir = join(root, edition.slice(0, 4), edition);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, '02-reviewed.md'), `**DESTAQUE 2 | SEGURANÇA**\n\n**[${item.title}](${item.url})**\n\n${item.summary}\n\n---\n`);
    }
    const violations = checkStaleHighlightRepeat(join(root, '2612', '261201'), root);
    assert.equal(violations.length, 1);
    assert.equal(violations[0].severity, 'error');
    assert.match(violations[0].message, /261127.*fato novo/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('#14530: different sample, single shared number, non-study and future edition do not match', () => {
  for (const changed of [
    { ...article, summary: article.summary.replace('679', '800') },
    { ...article, title: 'Notícia', summary: '679 jovens em 11 estados.' },
  ]) assert.deepEqual(findStaleHighlightRepeats([{ label: 'D1', ...changed }], [past], '261201'), []);
  assert.deepEqual(findStaleHighlightRepeats([{ label: 'D1', ...article }], [past], '261126'), []);
  assert.equal(findStaleHighlightRepeats([{ label: 'D1', ...article, url: 'https://outroveiculo.com/noticia' }], [past], '261201')[0]?.kind, 'study');
});
