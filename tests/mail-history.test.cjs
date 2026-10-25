const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('../cloud-control-worker/node_modules/typescript');

function harness() {
  const state = { instance: 'first', api: 'https://first.example/api', email: 'a@first.example', revision: 1, mailRevision: 0 };
  const changes = [];
  const calls = [];
  const responses = [];
  const fetch = async (kind, cursor) => {
    calls.push({ kind, cursor });
    const response = responses.shift();
    if (response instanceof Error) throw response;
    return await response;
  };
  const modules = {
    './MailService': { MailService: {
      loadInboxPage: cursor => fetch('inbox', cursor),
      loadSentPage: cursor => fetch('sent', cursor),
      loadStarredPage: cursor => fetch('starred', cursor),
      changesSince: revision => changes.filter(change => change.revision > revision)
    } },
    './SessionService': { SessionService: {
      getActiveInstanceId: () => state.instance,
      getApiBaseUrl: () => state.api
    } }
  };
  const exports = {};
  const code = fs.readFileSync(path.join(__dirname, '../mail/src/main/ets/common/MailHistoryLoader.ets'), 'utf8');
  const compiled = ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2021, module: ts.ModuleKind.CommonJS } });
  vm.runInNewContext(compiled.outputText, {
    exports,
    require: name => modules[name],
    AppStorage: { get: name => name === 'authEmail' ? state.email : name === 'mailRevision' ? state.mailRevision : state.revision }
  });
  const loader = new exports.MailHistoryLoader(exports.MailHistoryKind.Inbox);
  loader.reset();
  return { loader, calls, responses, state, changes, types: exports };
}

function page(ids, more = true, total = -1) {
  return { items: ids.map(id => ({ id, unread: true, starred: false, copy() { return {...this}; } })), nextCursor: ids.at(-1) || 0, hasMore: more, total };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

test('continues unknown-total history beyond first page with a stable cursor', async () => {
  const h = harness();
  h.responses.push(page([100, 99]), page([98, 97], false));
  assert.equal(await h.loader.loadNext(), true);
  assert.equal(h.loader.hasMore, true);
  assert.equal(await h.loader.loadNext(), true);
  assert.deepEqual(h.calls.map(call => call.cursor), [0, 99]);
  assert.equal(h.loader.items.length, 4);
  assert.equal(h.loader.hasMore, false);
  assert.equal(await h.loader.loadNext(), false);
  assert.equal(h.calls.length, 2);
});

test('overlapping page data is deduplicated including duplicate IDs within one page', async () => {
  const h = harness();
  h.responses.push(page([100, 99]), page([99, 98, 98], false));
  await h.loader.loadNext();
  await h.loader.loadNext();
  assert.deepEqual(Array.from(h.loader.items, item => item.id), [100, 99, 98]);
});

test('a service ignoring the cursor stops instead of requesting the same page forever', async () => {
  const h = harness();
  h.responses.push(page([100, 99]), page([100, 99]));
  await h.loader.loadNext();
  await h.loader.loadNext();
  assert.equal(h.loader.stalled, true);
  assert.equal(h.loader.hasMore, false);
  assert.equal(await h.loader.loadNext(), false);
});

test('only one request is active for a generation', async () => {
  const h = harness();
  const pending = deferred();
  h.responses.push(pending.promise);
  const first = h.loader.loadNext();
  assert.equal(await h.loader.loadNext(), false);
  pending.resolve(page([2], false));
  await first;
  assert.equal(h.calls.length, 1);
});

test('a non-progressing cursor is incomplete even when service marks hasMore false', async () => {
  const h = harness();
  h.responses.push(page([100, 99]), page([100, 99], false));
  await h.loader.loadNext();
  await h.loader.loadNext();
  assert.equal(h.loader.stalled, true);
  assert.equal(h.loader.hasMore, false);
});

test('an invalid zero cursor on a non-empty page is not a complete search', async () => {
  const h = harness();
  h.responses.push({ items: [{ id: 3 }], nextCursor: 0, hasMore: false, total: -1 });
  await h.loader.loadNext();
  assert.equal(h.loader.stalled, true);
});

test('cancel retains loaded results and rejects the in-flight next page', async () => {
  const h = harness();
  h.responses.push(page([9, 8]));
  await h.loader.loadNext();
  const pending = deferred();
  h.responses.push(pending.promise);
  const next = h.loader.loadNext();
  h.loader.cancel();
  pending.resolve(page([7, 6]));
  assert.equal(await next, false);
  assert.deepEqual(Array.from(h.loader.items, item => item.id), [9, 8]);
  h.responses.push(page([7], false));
  assert.equal(await h.loader.loadNext(), true);
  assert.deepEqual(h.calls.map(call => call.cursor), [0, 8, 8]);
});

test('old response cannot unlock or replace a newer in-flight search', async () => {
  const h = harness();
  const first = deferred();
  const second = deferred();
  h.responses.push(first.promise, second.promise);
  const older = h.loader.loadNext();
  h.loader.cancel();
  const newer = h.loader.loadNext();
  first.resolve(page([9]));
  assert.equal(await older, false);
  assert.equal(h.loader.loading, true);
  second.resolve(page([8], false));
  assert.equal(await newer, true);
  assert.deepEqual(Array.from(h.loader.items, item => item.id), [8]);
});

test('an instance switch discards old data and old errors', async () => {
  const h = harness();
  const pending = deferred();
  h.responses.push(pending.promise);
  const old = h.loader.loadNext();
  h.state.instance = 'second';
  pending.reject(new Error('old request failed'));
  assert.equal(await old, false);
  assert.equal(h.loader.items.length, 0);
  h.loader.reset();
  h.responses.push(page([3], false));
  assert.equal(await h.loader.loadNext(), true);
});

test('same instance after logout/login still rejects prior-session responses', async () => {
  const h = harness();
  const pending = deferred();
  h.responses.push(pending.promise);
  const old = h.loader.loadNext();
  h.state.revision++;
  pending.resolve(page([7]));
  assert.equal(await old, false);
  assert.equal(h.loader.items.length, 0);
});

test('network failure preserves history and cursor for retry', async () => {
  const h = harness();
  h.responses.push(page([8, 7]), new Error('offline'), page([6], false));
  await h.loader.loadNext();
  await assert.rejects(h.loader.loadNext(), /offline/);
  assert.equal(h.loader.items.length, 2);
  assert.equal(h.loader.loading, false);
  await h.loader.loadNext();
  assert.deepEqual(h.calls.map(call => call.cursor), [0, 7, 7]);
});

test('sent and starred use their own paging endpoints', async () => {
  const h = harness();
  for (const kind of [h.types.MailHistoryKind.Sent, h.types.MailHistoryKind.Starred]) {
    const loader = new h.types.MailHistoryLoader(kind);
    loader.reset();
    h.responses.push(page([5], false));
    await loader.loadNext();
  }
  assert.deepEqual(h.calls.map(call => call.kind), ['sent', 'starred']);
});

test('refresh cannot restore stale items from a concurrent local star/delete callback', async () => {
  const h = harness();
  const pending = deferred();
  h.responses.push(pending.promise);
  const loading = h.loader.loadNext();
  h.loader.replaceItems([{ id: 20 }]);
  pending.resolve(page([10], false));
  await loading;
  assert.deepEqual(Array.from(h.loader.items, item => item.id), [10]);
});

test('read/star/delete deltas keep the loaded window and next-page cursor', async () => {
  const h = harness(); h.responses.push(page(Array.from({length:200},(_,i)=>300-i)));
  await h.loader.loadNext();
  h.changes.push({revision:1,scope:h.types.MailHistoryLoader.sessionKey(),kind:'read',emailId:150});
  h.state.mailRevision=1;
  assert.equal(h.loader.applyChangesAfter(0),false); assert.equal(h.loader.items.length,200);
  assert.equal(h.loader.items.find(x=>x.id===150).unread,false);
  h.changes.push({revision:2,scope:h.types.MailHistoryLoader.sessionKey(),kind:'delete',emailId:150});
  h.state.mailRevision=2; h.loader.applyChangesAfter(1);
  assert.equal(h.loader.items.length,199);
  h.responses.push(page([100,99],false));await h.loader.loadNext();
  assert.equal(h.calls.at(-1).cursor,101);
});

test('head refresh adds new messages without discarding loaded history or cursor', async () => {
  const h=harness();h.responses.push(page([100,99]),page([98,97]));
  await h.loader.loadNext();await h.loader.loadNext();
  h.responses.push(page([102,101,100]));await h.loader.refreshHead();
  assert.deepEqual(Array.from(h.loader.items,x=>x.id),[102,101,100,99,98,97]);
  h.responses.push(page([96],false));await h.loader.loadNext();assert.equal(h.calls.at(-1).cursor,97);
});

test('in-flight old server data is patched by the newer local read/delete delta', async () => {
  const h=harness(),pending=deferred();h.responses.push(pending.promise);const loading=h.loader.loadNext();
  h.changes.push({revision:1,scope:h.types.MailHistoryLoader.sessionKey(),kind:'delete',emailId:100});
  h.state.mailRevision=1;pending.resolve(page([100,99]));await loading;
  assert.deepEqual(Array.from(h.loader.items,x=>x.id),[99]);
});

test('untyped revision or missed journal entries request a bounded head refresh', () => {
  const h=harness();h.state.mailRevision=2;assert.equal(h.loader.applyChangesAfter(0),true);
});

test('a head refresh removes remotely deleted head items but preserves older loaded pages',async()=>{
  const h=harness();h.responses.push(page([100,99,98]),page([97,96]));await h.loader.loadNext();await h.loader.loadNext();
  h.responses.push(page([100,98]));await h.loader.refreshHead();
  assert.deepEqual(Array.from(h.loader.items,x=>x.id),[100,98,97,96]);
});

test('a non-overlapping refreshed head reopens a completed cursor and fills the new-message gap', async () => {
  const h = harness(); h.responses.push(page([100, 99, 98], false)); await h.loader.loadNext();
  h.responses.push(page([200, 199, 198])); await h.loader.refreshHead();
  assert.deepEqual(Array.from(h.loader.items, item => item.id), [200, 199, 198, 100, 99, 98]);
  assert.equal(h.loader.hasMore, true);
  h.responses.push(page([197, 196, 195]), page([100, 99, 98], false));
  await h.loader.loadNext(); await h.loader.loadNext();
  assert.deepEqual(h.calls.map(call => call.cursor), [0, 0, 198, 195]);
  assert.deepEqual(Array.from(h.loader.items, item => item.id), [200, 199, 198, 197, 196, 195, 100, 99, 98]);
  assert.equal(h.loader.hasMore, false); assert.equal(h.loader.stalled, false);
});

test('adding an old star rescans beyond an overlapping first page and a formerly complete history', async () => {
  const h = harness(), loader = new h.types.MailHistoryLoader(h.types.MailHistoryKind.Starred); loader.reset();
  h.responses.push(page([300, 200]), page([100], false)); await loader.loadNext(); await loader.loadNext();
  h.state.mailRevision = 1;
  h.changes.push({ revision: 1, scope: h.types.MailHistoryLoader.sessionKey(), kind: 'star', emailId: 150, value: true });
  assert.equal(loader.applyChangesAfter(0), true);
  h.responses.push(page([300, 200])); await loader.refreshHead();
  assert.equal(loader.hasMore, true);
  h.responses.push(page([150, 100], false)); await loader.loadNext();
  assert.equal(h.calls.at(-1).cursor, 200);
  assert.deepEqual(Array.from(loader.items, item => item.id), [300, 200, 150, 100]);
  assert.equal(loader.hasMore, false);
});

test('reconciliation traverses fully cached pages to find a newly starred older message', async () => {
  const h = harness(), loader = new h.types.MailHistoryLoader(h.types.MailHistoryKind.Starred); loader.reset();
  h.responses.push(page([300, 200]), page([150, 100], false)); await loader.loadNext(); await loader.loadNext();
  h.state.mailRevision = 1;
  h.changes.push({ revision: 1, scope: h.types.MailHistoryLoader.sessionKey(), kind: 'star', emailId: 50, value: true });
  loader.applyChangesAfter(0);
  h.responses.push(page([300, 200]), page([150, 100]), page([50], false));
  await loader.refreshHead(); await loader.loadNext();
  assert.equal(loader.hasMore, true); assert.equal(loader.stalled, false);
  await loader.loadNext();
  assert.deepEqual(Array.from(loader.items, item => item.id), [300, 200, 150, 100, 50]);
});

test('reconciled cached slices remove remotely deleted rows while retaining unverified older rows', async () => {
  const h = harness(); h.responses.push(page([100, 99, 98]), page([97, 96], false));
  await h.loader.loadNext(); await h.loader.loadNext();
  h.responses.push(page([200, 199])); await h.loader.refreshHead();
  h.responses.push(page([100, 98])); await h.loader.loadNext();
  assert.deepEqual(Array.from(h.loader.items, item => item.id), [200, 199, 100, 98, 97, 96]);
  h.responses.push(page([96], false)); await h.loader.loadNext();
  assert.deepEqual(Array.from(h.loader.items, item => item.id), [200, 199, 100, 98, 96]);
  assert.equal(h.loader.stalled, false);
});
