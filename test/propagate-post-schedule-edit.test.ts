import { it } from 'node:test';
import assert from 'node:assert/strict';
import { propagatePostScheduleEdit, main, sitePageArgv, type PropagateDeps } from '../scripts/propagate-post-schedule-edit.ts';
import { KitCorruptedTextError } from '../scripts/lib/kit-broadcasts.ts';

function fixture() {
  const events: string[] = [];
  const snapshot = { status: 'scheduled', send_at: '2099-01-01T09:00:00Z', published_at: null, content: 'old' };
  let reads = 0;
  const deps: PropagateDeps = {
    editionDir: 'data/editions/261220',
    get: async () => { events.push('get'); reads++; return { ...snapshot, content: reads >= 3 ? 'new' : 'old' }; },
    update: async body => { events.push('update'); assert.deepEqual(body, { content: 'new', send_at: snapshot.send_at }); },
    render: () => { events.push('render'); return 'new'; },
    publishSite: () => { events.push('site'); }, log: () => {}, now: () => 0,
  };
  return { deps, events, snapshot };
}
it('requires explicit guard before any effect', async () => {
  const { deps, events } = fixture();
  await assert.rejects(propagatePostScheduleEdit(false, deps), /Requer/);
  assert.deepEqual(events, []);
});
it('preserves live send_at and verifies via GET before site', async () => {
  const { deps, events } = fixture();
  await propagatePostScheduleEdit(true, deps);
  assert.deepEqual(events, ['get', 'render', 'get', 'update', 'get', 'site']);
});
for (const change of [{ send_at: '2099-01-02T09:00:00Z' }, { content: 'wrong' }, { status: 'completed' }, { status: 'aborted' }]) {
  it(`stops site when reread differs: ${JSON.stringify(change)}`, async () => {
    const { deps, events } = fixture();
    const get = deps.get;
    let reads = 0;
    deps.get = async () => ({ ...await get(), ...(++reads === 3 ? change : {}) });
    await assert.rejects(propagatePostScheduleEdit(true, deps), /releitura/);
    assert.ok(!events.includes('site'));
  });
}
it('refuses draft, sent, aborted and imminent broadcasts before rendering (#15997)', async () => {
  for (const change of [{ status: 'draft' }, { status: 'sent' }, { status: 'aborted' },{ send_at: null }, { send_at: '1970-01-01T00:01:00Z' }]) {
    const { deps, events, snapshot } = fixture();
    deps.get = async () => ({ ...snapshot, ...change });
    await assert.rejects(propagatePostScheduleEdit(true, deps), /Broadcast precisa/);
    assert.deepEqual(events, []);
  }
});
it('recusa local de texto corrompido não anuncia DESAGENDADO nem republica o site (#17412)', async () => {
  const { deps, events } = fixture();
  deps.update = async () => { throw new KitCorruptedTextError('content', 'x'); };
  await assert.rejects(propagatePostScheduleEdit(true, deps), (e: Error) => {
    assert.match(e.message, /Nada foi alterado/);
    assert.doesNotMatch(e.message, /DESAGENDADO/);
    return true;
  });
  assert.ok(!events.includes('site'));
});
it('refuses concurrent changes before PATCH', async () => {
  const { deps, events } = fixture();
  const get = deps.get;
  let reads = 0;
  deps.get = async () => ({ ...await get(), ...(++reads === 2 ? { content: 'editor edit' } : {}) });
  await assert.rejects(propagatePostScheduleEdit(true, deps), /mudou/);
  assert.ok(!events.includes('update'));
});

it('CLI refuses before resolving edition or credentials', async () => {
  await assert.rejects(main(['--edition-dir', '/nonexistent']), /Requer/);
});

it('site step argv carries --slug-from-d1 and --sitemap (#15991)', () => {
  const [script, args] = sitePageArgv('/ed');
  assert.equal(script, 'publish-edition-site-page.ts');
  assert.ok(args.includes('--slug-from-d1'));
  assert.equal(args[args.indexOf('--sitemap') + 1], 'workers/site/public/sitemap.xml');
  assert.deepEqual(args.slice(0, 2), ['--edition-dir', '/ed']);
  assert.ok(args.includes('--no-fresh-code-fallback') && args.includes('--no-merge-waiter'));
});

it('PATCH zeroing send_at is rescheduled, status absent tolerated (#15990)', async () => {
  const { deps, events, snapshot } = fixture();
  let sendAt: string | null = snapshot.send_at;
  let content = 'old';
  deps.get = async () => ({ send_at: sendAt, content });
  deps.update = async body => {
    events.push('update');
    if (body.content !== undefined) { content = body.content; sendAt = null; } else sendAt = body.send_at;
  };
  await propagatePostScheduleEdit(true, deps);
  assert.equal(events.filter(e => e === 'update').length, 2);
  assert.ok(events.includes('site'));
});

it('failed reschedule says DESAGENDADO and carries the command (#15990)', async () => {
  const { deps, events, snapshot } = fixture();
  let sendAt: string | null = snapshot.send_at;
  let content = 'old';
  deps.get = async () => ({ send_at: sendAt, content });
  deps.update = async body => { if (body.content !== undefined) { content = body.content; sendAt = null; } };
  await assert.rejects(
    propagatePostScheduleEdit(true, deps),
    /DESAGENDADO.*schedule-newsletter-kit\.ts --edition-dir data\/editions\/261220 --scheduled-at 2099-01-01T09:00:00Z/,
  );
  assert.ok(!events.includes('site'));
});

it('content with appended Kit badge is accepted (#15990)', async () => {
  const { deps, events, snapshot } = fixture();
  let reads = 0;
  deps.get = async () => ({ send_at: snapshot.send_at, content: reads++ >= 2 ? 'new <p>Built with Kit</p>' : 'old' });
  await propagatePostScheduleEdit(true, deps);
  assert.ok(events.includes('site'));
});
