import { it } from 'node:test';
import assert from 'node:assert/strict';
import { propagatePostScheduleEdit, main, type PropagateDeps } from '../scripts/propagate-post-schedule-edit.ts';

function fixture() {
  const events: string[] = [];
  const snapshot = { status: 'scheduled', send_at: '2099-01-01T09:00:00Z', published_at: null, content: 'old' };
  let reads = 0;
  const deps: PropagateDeps = {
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
for (const change of [{ send_at: null }, { send_at: '2099-01-02T09:00:00Z' }, { content: 'wrong' }, { status: 'completed' }]) {
  it(`stops site when reread differs: ${JSON.stringify(change)}`, async () => {
    const { deps, events } = fixture();
    const get = deps.get;
    let reads = 0;
    deps.get = async () => ({ ...await get(), ...( ++reads === 3 ? change : {}) });
    await assert.rejects(propagatePostScheduleEdit(true, deps), /releitura/);
    assert.ok(!events.includes('site'));
  });
}
it('refuses draft, sent and imminent broadcasts before rendering', async () => {
  for (const change of [{ status: 'draft' }, { published_at: '2026-01-01' }, { send_at: '1970-01-01T00:01:00Z' }]) {
    const { deps, events, snapshot } = fixture();
    deps.get = async () => ({ ...snapshot, ...change });
    await assert.rejects(propagatePostScheduleEdit(true, deps), /Broadcast precisa/);
    assert.deepEqual(events, []);
  }
});
it('refuses concurrent changes before PATCH', async () => {
  const { deps, events } = fixture();
  const get = deps.get;
  let reads = 0;
  deps.get = async () => ({ ...await get(), ...( ++reads === 2 ? { content: 'editor edit' } : {}) });
  await assert.rejects(propagatePostScheduleEdit(true, deps), /mudou/);
  assert.ok(!events.includes('update'));
});

it('CLI refuses before resolving edition or credentials', async () => {
  await assert.rejects(main(['--edition-dir', '/nonexistent']), /Requer/);
});
