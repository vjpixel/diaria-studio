import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import sharp from 'sharp';
import { publishAvulso, prepareAvulsoImages, validateAvulso } from '../scripts/publish-instagram-avulso.ts';
const input = { conta: 'vjpixel', imagens: ['a.png'], legenda: 'Comente QUIZ', utmContent: 'quiz-post-15750' };
for (const count of [1, 3]) test(`Graph offline: ${count} imagens, ordem, legenda e permalink`, async () => {
  const calls: { path: string; params: URLSearchParams }[] = [];
  const records: any[] = [];
  let id = 0;
  const result = await publishAvulso({ ...input, imagens: Array(count).fill('a.png') }, {
    token: 'secret', upload: async () => Array.from({ length: count }, (_, i) => `https://img/${i}.jpg`),
    save: r => records.push(structuredClone(r)), sleep: async () => {},
    fetch: async (url, init) => {
      const path = new URL(String(url)).pathname.split('/').pop()!;
      const params = init?.body instanceof URLSearchParams ? init.body : new URL(String(url)).searchParams;
      calls.push({ path, params });
      const data = path === '17841400101313334' ? { id: path, username: 'vjpixel' }
        : path === 'media' ? { id: `c${++id}` }
        : path === 'media_publish' ? { id: 'post' }
        : path === 'post' ? { permalink: 'https://www.instagram.com/p/example/' }
        : { status_code: 'FINISHED' };
      return Response.json(data);
    },
  });
  assert.equal(result.status, 'published');
  assert.equal(result.permalink, 'https://www.instagram.com/p/example/');
  const containers = calls.filter(c => c.path === 'media');
  if (count === 1) assert.equal(containers[0].params.get('caption'), input.legenda);
  else {
    assert.deepEqual(containers.slice(0, count).map(c => c.params.get('image_url')), ['https://img/0.jpg', 'https://img/1.jpg', 'https://img/2.jpg']);
    assert.ok(containers.slice(0, count).every(c => c.params.get('is_carousel_item') === 'true' && !c.params.has('caption')));
    assert.equal(containers[count].params.get('children'), 'c1,c2,c3');
    assert.equal(containers[count].params.get('media_type'), 'CAROUSEL');
  }
  assert.equal(calls.filter(c => c.path === 'media_publish').length, 1);
  assert.ok(records.some(r => r.status === 'send_unknown' && r.ig_container_id));
  assert.ok(!JSON.stringify(records).includes('secret'));
});
test('erro API não publica e fica registrado', async () => {
  const records: any[] = [];
  let uploaded = false;
  await assert.rejects(publishAvulso(input, {
    token: 'secret', upload: async () => { uploaded = true; return []; }, save: r => records.push(structuredClone(r)),
    fetch: async () => Response.json({ error: { code: 190, message: 'secret' } }),
  }), /API error/);
  assert.equal(uploaded, false);
  assert.equal(records.at(-1).status, 'failed');
  assert.ok(!JSON.stringify(records).includes('secret'));
});
test('falha ambígua no publish não cria outro container nem republica', async () => {
  let creates = 0, publishes = 0, statusReads = 0;
  const record = await publishAvulso(input, {
    token: 'secret', upload: async () => ['https://img/0.jpg'], save: () => {}, sleep: async () => {},
    fetch: async (url) => {
      const path = new URL(String(url)).pathname.split('/').pop();
      if (path === '17841400101313334') return Response.json({ id: path, username: 'vjpixel' });
      if (path === 'media') { creates++; return Response.json({ id: 'c' }); }
      if (path === 'media_publish') { publishes++; throw new Error('network'); }
      if (++statusReads > 1) throw new Error('network');
      return Response.json({ status_code: 'FINISHED' });
    },
  });
  assert.equal(record.status, 'send_unknown');
  assert.equal(creates, 1); assert.equal(publishes, 1);
});
test('PNG vira JPEG íntegro com prefixo img- e chave estável', async () => {
  const dir = mkdtempSync(resolve(tmpdir(), 'avulso-test-'));
  try {
    const path = resolve(dir, 'a.png');
    writeFileSync(path, await sharp({ create: { width: 80, height: 100, channels: 4, background: '#f00' } }).png().toBuffer());
    const keys: string[] = [];
    for (let i = 0; i < 2; i++) await prepareAvulsoImages([path], async (file, key) => {
      assert.equal((await sharp(readFileSync(file)).metadata()).format, 'jpeg');
      assert.match(key, /^img-instagram-avulso-vjpixel-[a-f0-9]{64}\.jpg$/);
      keys.push(key); return `https://img/${key}`;
    });
    assert.equal(keys[0], keys[1]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
test('schedule e conta diferente são recusados antes de efeitos', () => {
  assert.throws(() => validateAvulso({ ...input, schedule: '2027-01-01' }), /pendente/);
  assert.throws(() => validateAvulso({ ...input, conta: 'diaria' }), /vjpixel/);
});
