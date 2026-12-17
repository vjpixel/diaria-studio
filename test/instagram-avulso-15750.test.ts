import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import sharp from 'sharp';
import { publishAvulso, prepareAvulsoImages, validateAvulso, main, findUtmContentConflict } from '../scripts/publish-instagram-avulso.ts';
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
  assert.throws(() => validateAvulso({ ...input, schedule: '2027-01-01' }), /não agenda/);
  assert.throws(() => validateAvulso({ ...input, conta: 'diaria' }), /vjpixel/);
});

// --- main() (#15895): tudo offline, deps injetadas, registro temporário ---
async function withTmp<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(resolve(tmpdir(), 'avulso-main-'));
  try { return await fn(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}
function mainDeps(over: Record<string, unknown> = {}) {
  const trace = { env: 0, publish: 0 };
  const deps = {
    loadEnv: () => { trace.env++; process.env.FACEBOOK_VJPIXEL_PAGE_ACCESS_TOKEN = 'secret'; },
    readConfig: () => ({ poll: { kv_namespace_id: 'kv', worker_url: 'https://w' } }),
    publish: (async () => { trace.publish++; return { status: 'published' }; }) as any,
    ...over,
  };
  return { deps, trace };
}
function baseArgv(dir: string, extra: string[] = []) {
  const legenda = resolve(dir, 'l.txt');
  writeFileSync(legenda, 'Comente QUIZ');
  return ['--conta', 'vjpixel', '--imagens', 'a.png', '--legenda', legenda, '--utm-content', 'quiz-main-15895', ...extra];
}
const silent = async <T>(fn: () => Promise<T>): Promise<T> => {
  const orig = console.log; console.log = () => {};
  try { return await fn(); } finally { console.log = orig; }
};
test('main: --registro obrigatório; nada de env nem publish', async () => withTmp(async dir => {
  const { deps, trace } = mainDeps();
  await assert.rejects(main(baseArgv(dir), deps), /--registro é obrigatório/);
  assert.deepEqual(trace, { env: 0, publish: 0 });
}));
test('main: --schedule recusado antes de loadEnv e da reserva do registro', async () => withTmp(async dir => {
  const { deps, trace } = mainDeps();
  const registro = resolve(dir, 'r.json');
  await assert.rejects(main(baseArgv(dir, ['--registro', registro, '--schedule', '2027-01-01T10:00']), deps), /não agenda/);
  assert.deepEqual(trace, { env: 0, publish: 0 });
  assert.throws(() => readFileSync(registro), /ENOENT/);
}));
test('main: registro existente é recusado (wx) e não é sobrescrito', async () => withTmp(async dir => {
  const { deps, trace } = mainDeps();
  const registro = resolve(dir, 'r.json');
  writeFileSync(registro, '{"status":"published","utm_content":"outro"}');
  await assert.rejects(main(baseArgv(dir, ['--registro', registro]), deps), /EEXIST/);
  assert.equal(trace.publish, 0);
  assert.equal(readFileSync(registro, 'utf8'), '{"status":"published","utm_content":"outro"}');
}));
test('main: reserva o registro e publica; imagens com espaço são aparadas', async () => withTmp(async dir => {
  let seen: string[] = [];
  const { deps, trace } = mainDeps({ publish: async (i: any) => { seen = i.imagens; return { status: 'published' }; } });
  const registro = resolve(dir, 'r.json');
  const argv = baseArgv(dir, ['--registro', registro]);
  argv[argv.indexOf('a.png')] = ' a.png , b.png ';
  assert.equal(await silent(() => main(argv, deps)), 0);
  assert.deepEqual(seen, ['a.png', 'b.png']);
  assert.equal(trace.env, 1);
  assert.equal(JSON.parse(readFileSync(registro, 'utf8')).status, 'reserved');
}));
test('main: reenvio com outro --registro e mesmo utm_content é recusado', async () => withTmp(async dir => {
  const { deps, trace } = mainDeps();
  writeFileSync(resolve(dir, 'antigo.json'), JSON.stringify({ status: 'send_unknown', utm_content: 'quiz-main-15895' }));
  await assert.rejects(main(baseArgv(dir, ['--registro', resolve(dir, 'novo.json')]), deps), /já usado/);
  assert.equal(trace.publish, 0);
  assert.throws(() => readFileSync(resolve(dir, 'novo.json')), /ENOENT/);
}));
test('findUtmContentConflict: failed e arquivo ilegível não bloqueiam', async () => withTmp(async dir => {
  writeFileSync(resolve(dir, 'falhou.json'), JSON.stringify({ status: 'failed', utm_content: 'x-1' }));
  writeFileSync(resolve(dir, 'lixo.json'), 'não é json');
  assert.equal(findUtmContentConflict(resolve(dir, 'n.json'), 'x-1'), null);
}));
test('resposta não-JSON da Graph não ecoa o corpo no registro', async () => {
  const records: any[] = [];
  await assert.rejects(publishAvulso(input, {
    token: 'secret', upload: async () => [], save: r => records.push(structuredClone(r)),
    fetch: async () => new Response('<html>segredo-no-corpo</html>', { status: 200 }),
  }), /resposta não-JSON/);
  assert.ok(!JSON.stringify(records).includes('segredo-no-corpo'));
  assert.equal(records.at(-1).status, 'failed');
});
