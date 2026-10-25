const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require(process.env.ARKTS_TEST_TYPESCRIPT || 'D:/DevEco Studio/tools/hvigor/hvigor/node_modules/typescript');

// Production source runs against synthetic, in-memory files only. No picker,
// account credentials, real attachment files, network, or device is accessed.
function load(name, modules, globals = {}) {
  const source = fs.readFileSync(path.join(__dirname, '../mail/src/main/ets/common', name + '.ets'), 'utf8');
  const code = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2021, module: ts.ModuleKind.CommonJS }
  }).outputText;
  const module = { exports: {} };
  vm.runInNewContext(code, {
    module, exports: module.exports, console, Error,
    require: id => { assert.ok(id in modules, 'unexpected module: ' + id); return modules[id]; },
    ...globals
  });
  return module.exports;
}

function harness() {
  const files = new Map();
  const handles = new Map();
  const storage = new Map([['authEmail', 'synthetic@example.org'], ['authToken', 'synthetic-only'], ['currentAccountId', 7]]);
  const stats = { opens: 0, copies: 0, encodes: 0, readOffsets: [] };
  const state = { maxRead: 8191 };
  let nextFd = 0;
  const modes = { CREATE: 1, WRITE_ONLY: 2, TRUNC: 4, READ_ONLY: 8 };
  function open(filePath, mode) {
    stats.opens++;
    if (!files.has(filePath) && !(mode & modes.CREATE)) throw new Error('missing file');
    if (!files.has(filePath) || (mode & modes.TRUNC)) files.set(filePath, Buffer.alloc(0));
    const file = { fd: ++nextFd };
    handles.set(file.fd, filePath);
    return file;
  }
  const fileIo = {
    OpenMode: modes,
    accessSync: filePath => files.has(filePath),
    mkdirSync: filePath => files.set(filePath, null),
    listFileSync: dir => [...files.keys()].filter(p => p.startsWith(dir + '/') && !p.slice(dir.length + 1).includes('/'))
      .map(p => p.slice(dir.length + 1)),
    readTextSync: filePath => files.get(filePath).toString('utf8'),
    open: async (filePath, mode) => open(filePath, mode),
    openSync: open,
    stat: async fd => ({ size: files.get(handles.get(fd)).byteLength }),
    copyFile: async (source, destination) => {
      stats.copies++;
      files.set(handles.get(destination), Buffer.from(files.get(handles.get(source))));
    },
    read: async (fd, target, options) => {
      stats.readOffsets.push(options.offset);
      const source = files.get(handles.get(fd));
      const length = Math.min(target.byteLength, source.byteLength - options.offset, state.maxRead);
      new Uint8Array(target).set(source.subarray(options.offset, options.offset + length));
      return length;
    },
    writeSync: (fd, data) => {
      const filePath = handles.get(fd);
      const bytes = Buffer.from(data);
      files.set(filePath, Buffer.concat([files.get(filePath), bytes]));
      return bytes.byteLength;
    },
    fsync: async () => {}, fsyncSync: () => {},
    closeSync: file => handles.delete(file.fd),
    unlinkSync: filePath => files.delete(filePath),
    renameSync: (from, to) => { files.set(to, files.get(from)); files.delete(from); }
  };
  const util = {
    Type: { BASIC: 0 },
    Base64Helper: class {
      async encodeToString(bytes) { stats.encodes++; return Buffer.from(bytes).toString('base64'); }
    },
    TextEncoder: class { encodeInto(text) { return new Uint8Array(Buffer.from(text, 'utf8')); } }
  };
  const models = load('MailModels', {});
  const modules = { '@kit.CoreFileKit': { fileIo }, '@kit.ArkTS': { util }, './MailModels': models };
  const context = { filesDir: '/synthetic/private/files' };
  function restart() {
    const attachments = load('DraftAttachmentStore', modules);
    const drafts = load('DraftService', {
      ...modules, './DraftAttachmentStore': attachments,
      '@kit.ArkData': { preferences: { getPreferencesSync: () => ({ getSync: () => '' }) } },
      './InstanceRegistry': { InstanceRegistry: { getActiveInstanceId: () => 'synthetic-instance' } }
    }, { AppStorage: {
      get: key => storage.get(key), set: (key, value) => storage.set(key, value),
      setOrCreate: (key, value) => { if (!storage.has(key)) storage.set(key, value); }
    } });
    drafts.DraftService.initialize(context);
    assert.equal(storage.get('draftStorageError'), false);
    return { ...attachments, ...drafts };
  }
  return { files, handles, stats, state, restart, ...restart() };
}

test('empty picker file is rejected before private copy and file handles are closed', async () => {
  const h = harness();
  h.files.set('picker://synthetic/empty.txt', Buffer.alloc(0));
  await assert.rejects(h.DraftAttachmentStore.importUri('picker://synthetic/empty.txt'), /ATTACHMENT_EMPTY/);
  assert.equal(h.stats.copies, 0);
  assert.equal(h.handles.size, 0);
  assert.equal([...h.files.keys()].filter(p => p.endsWith('.bin')).length, 0);
});

test('legacy zero-byte draft attachment cannot become an empty Base64 payload', async () => {
  const h = harness();
  const opens = h.stats.opens;
  await assert.rejects(h.DraftAttachmentStore.readForSending([
    { filename: 'empty.txt', storageName: '123-0.bin', size: 0, type: 'text/plain' }
  ]), /ATTACHMENT_EMPTY/);
  assert.equal(h.stats.opens, opens);
  assert.equal(h.stats.encodes, 0);
});

test('a private attachment truncated after import is rejected as empty before sending', async () => {
  const h = harness();
  h.files.set('picker://synthetic/text.txt', Buffer.from('synthetic body', 'utf8'));
  const attachment = await h.DraftAttachmentStore.importUri('picker://synthetic/text.txt');
  h.files.set('/synthetic/private/files/mail-draft-attachments/' + attachment.storageName, Buffer.alloc(0));
  await assert.rejects(h.DraftAttachmentStore.readForSending([attachment]), /ATTACHMENT_EMPTY/);
  assert.equal(h.stats.encodes, 0);
  assert.equal(h.handles.size, 0);
});

test('UTF-8 attachment survives draft restart, expired picker URI, partial reads and Base64 roundtrip', async () => {
  const h = harness();
  const filename = '合成 附件测试.txt';
  const uri = 'picker://synthetic/' + encodeURIComponent(filename);
  const original = Buffer.from('云笺集附件测试 / UTF-8 \u{1F4E8}\r\n'.repeat(12000), 'utf8');
  assert.ok(original.byteLength > 256 * 1024);
  h.files.set(uri, original);
  const attachment = await h.DraftAttachmentStore.importUri(uri);
  const draft = new h.MailDraft();
  const owner = h.DraftService.captureOwner();
  draft.instanceId = owner.instanceId; draft.ownerEmail = owner.email; draft.senderAccountId = owner.accountId;
  draft.toEmail = 'synthetic-recipient@example.org'; draft.subject = 'Synthetic fixture'; draft.content = 'Not sent';
  draft.attachments = [attachment];
  const id = h.DraftService.saveDraft(draft);
  h.files.delete(uri);
  const restarted = h.restart();
  const restored = restarted.DraftService.getOwnedDraft(id, restarted.DraftService.captureOwner());
  assert.equal(restored.attachments[0].filename, filename);
  assert.equal(restored.attachments[0].size, original.byteLength);
  const outgoing = await restarted.DraftAttachmentStore.readForSending(restored.attachments);
  assert.equal(outgoing.length, 1);
  assert.equal(outgoing[0].filename, filename);
  assert.deepEqual(Buffer.from(outgoing[0].content, 'base64'), original);
  assert.ok(h.stats.readOffsets.length > 2);
  assert.equal(h.stats.readOffsets[0], 0);
  assert.equal(h.stats.readOffsets[1], h.state.maxRead);
  assert.equal(h.handles.size, 0);
});

test('nonempty all-zero binary content remains a valid attachment', async () => {
  const h = harness();
  const original = Buffer.alloc(17);
  h.files.set('picker://synthetic/zeros.bin', original);
  const attachment = await h.DraftAttachmentStore.importUri('picker://synthetic/zeros.bin');
  const outgoing = await h.DraftAttachmentStore.readForSending([attachment]);
  assert.deepEqual(Buffer.from(outgoing[0].content, 'base64'), original);
  assert.equal(h.handles.size, 0);
});

test('empty attachment message has one explicit resource in both shipped locales', () => {
  for (const locale of ['base', 'en_US']) {
    const raw = fs.readFileSync(path.join(__dirname, '../mail/src/main/resources', locale, 'element/string.json'), 'utf8');
    const resources = JSON.parse(raw.replace(/^\uFEFF/, '')).string;
    const matches = resources.filter(item => item.name === 'mailfix_attachment_empty');
    assert.equal(matches.length, 1);
    assert.match(matches[0].value, /0/);
  }
});
