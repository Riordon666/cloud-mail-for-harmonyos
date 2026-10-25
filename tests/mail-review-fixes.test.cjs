const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const ts=require(process.env.ARKTS_TEST_TYPESCRIPT || 'D:/DevEco Studio/tools/hvigor/hvigor/node_modules/typescript');
function load(file,mocks={}) {
  const source=fs.readFileSync(path.join(__dirname,'../mail/src/main/ets/common',file+'.ets'),'utf8');
  const module={exports:{}};
  vm.runInNewContext(ts.transpileModule(source,{compilerOptions:{target:ts.ScriptTarget.ES2021,module:ts.ModuleKind.CommonJS}}).outputText,
    {module,exports:module.exports,require:name=>{assert.ok(name in mocks,'Missing mock '+name);return mocks[name];},console});
  return module.exports;
}
test('HTML-only forward becomes readable text while keeping encoded literal markup literal',()=>{
  const {MailBodyText}=load('MailBodyText');
  assert.equal(MailBodyText.fromHtml('<head><style>bad</style></head><div>Hello <b>world</b></div><p>A &amp; B &#x4E2D; &#25991;</p><script>hidden()</script>'),'Hello world\nA & B 中 文');
  assert.equal(MailBodyText.fromHtml('<p>&lt;b&gt;literal&lt;/b&gt;</p>'),'<b>literal</b>');
});
test('default mail CSP permits inline/configured image origins but not tracking pixels, scripts or HTTP',()=>{
  const {MailImagePrivacy}=load('MailImagePrivacy',{'@kit.ArkData':{preferences:{}}});
  const policy=MailImagePrivacy.policy('https://cdn.example/images/','https://mail.example/api/oss/',false);
  assert.match(policy,/img-src data: blob: https:\/\/cdn.example https:\/\/mail.example;/);
  assert.match(policy,/script-src 'none'/);assert.match(policy,/default-src 'none'/);assert.doesNotMatch(policy,/img-src[^;]* https:;/);
  assert.match(MailImagePrivacy.policy('https://cdn.example/', '',true),/img-src[^;]* https:;/);
  assert.doesNotMatch(MailImagePrivacy.policy('https://evil.example"; img-src *','http://mail.example/',false),/evil|http:/);
});
test('sender image permission is scoped, persisted, revocable and fails closed on corrupt settings',()=>{
  const storage=new Map();const store={getSync:(k,d)=>storage.get(k)??d,putSync:(k,v)=>storage.set(k,v),flushSync(){}};
  const {MailImagePrivacy:p}=load('MailImagePrivacy',{'@kit.ArkData':{preferences:{getPreferencesSync:()=>store}}});
  assert.equal(p.isTrusted({},'one|owner','sender@example.com'),false);
  p.setTrusted({},'one|owner','sender@example.com',true);
  assert.equal(p.isTrusted({},'one|owner','sender@example.com'),true);
  assert.equal(p.isTrusted({},'two|owner','sender@example.com'),false);
  assert.equal(p.isTrusted({},'one|other','sender@example.com'),false);
  p.setTrusted({},'one|owner','sender@example.com',false);assert.equal(p.isTrusted({},'one|owner','sender@example.com'),false);
  storage.set('senders','broken');assert.equal(p.isTrusted({},'one|owner','sender@example.com'),false);
});
function downloadHarness(options={}) {
  const files=new Map(),handles=new Map();let fd=0,destroyed=false,maxChunk=0,writes=0;
  const callbacks={};const request={on:(name,fn)=>callbacks[name]=fn,destroy(){destroyed=true;},
    async requestInStream(){await new Promise(resolve=>setImmediate(resolve));
      const block=new ArrayBuffer(options.chunkSize||256*1024),count=options.count??28;
      callbacks.dataReceiveProgress?.({receiveSize:0,totalSize:options.total??block.byteLength*count});
      for(let i=0;i<count&&!destroyed;i++)callbacks.dataReceive(block);
      if(!destroyed)callbacks.dataEnd();return options.status??200;}};
  const fileIo={OpenMode:{CREATE:1,WRITE_ONLY:2,TRUNC:4},async open(p){files.set(p,0);const file={fd:++fd};handles.set(file.fd,p);return file;},
    writeSync(f,b){maxChunk=Math.max(maxChunk,b.byteLength);writes++;const n=options.partial?Math.max(1,Math.floor(b.byteLength/2)):b.byteLength;files.set(handles.get(f),files.get(handles.get(f))+n);return n;},
    async fsync(){},closeSync(file){handles.delete(file.fd);},accessSync:p=>files.has(p),unlinkSync:p=>files.delete(p)};
  const {AttachmentDownloadTask}=load('AttachmentDownloadTask',{'@kit.NetworkKit':{http:{createHttp:()=>request,RequestMethod:{GET:'GET'}}},'@kit.CoreFileKit':{fileIo}});
  return {task:new AttachmentDownloadTask(),files,handles,stats:()=>({maxChunk,writes,destroyed}),AttachmentDownloadTask};
}
test('attachment download streams more than 5MiB with bounded chunks and cleans its temporary file',async()=>{
  const h=downloadHarness();const progress=[];const p=await h.task.download({cacheDir:'/cache'},'https://mail.example/file',(a,b)=>progress.push([a,b]));
  assert.equal(h.files.get(p),7*1024*1024);assert.equal(h.stats().maxChunk,256*1024);assert.equal(h.handles.size,0);
  assert.equal(progress.at(-1)[0],7*1024*1024);h.task.cleanup();assert.equal(h.files.size,0);
});
test('streaming handles partial file writes rather than claiming an incomplete file was saved',async()=>{
  const h=downloadHarness({count:2,chunkSize:128,partial:true});const p=await h.task.download({cacheDir:'/cache'},'https://mail.example/file',()=>{});
  assert.equal(h.files.get(p),256);assert.ok(h.stats().writes>2);h.task.cleanup();
});
test('download cancellation rejects and removes partial data',async()=>{
  const h=downloadHarness();await assert.rejects(h.task.download({cacheDir:'/cache'},'https://mail.example/file',()=>h.task.cancel()),/DOWNLOAD_CANCELLED/);
  assert.equal(h.files.size,0);assert.equal(h.handles.size,0);assert.equal(h.stats().destroyed,true);
});
test('oversize and HTTP-error downloads never leave a saveable partial file',async()=>{
  for(const options of [{total:101*1024*1024},{status:404}]){
    const h=downloadHarness(options);await assert.rejects(h.task.download({cacheDir:'/cache'},'https://mail.example/file',()=>{}));
    assert.equal(h.files.size,0);assert.equal(h.handles.size,0);
  }
});
test('old drafts above the aggregate attachment budget fail before reading any file',async()=>{
  let opened=false;const {DraftAttachmentStore:s}=load('DraftAttachmentStore',{'@kit.CoreFileKit':{fileIo:{open(){opened=true;}}},'@kit.ArkTS':{util:{}},'./MailModels':{MailAttachment:class{}}});
  await assert.rejects(s.readForSending([{size:10*1024*1024},{size:10*1024*1024},{size:1}]),/ATTACHMENTS_TOTAL_TOO_LARGE/);
  assert.equal(opened,false);assert.equal(s.totalBytes([{size:123},{size:456}]),579);
});
test('list datasource emits item deltas instead of reloading the entire populated list',()=>{
  const {MailListDataSource}=load('MailListDataSource');const source=new MailListDataSource(),events=[];
  source.registerDataChangeListener({onDataReloaded:()=>events.push('reload'),onDataChange:i=>events.push('change:'+i),onDataAdd:i=>events.push('add:'+i),onDataDelete:i=>events.push('delete:'+i)});
  const a={id:2},b={id:1};source.setData([a,b]);events.length=0;
  source.setData([{id:3},a,{id:1,unread:false}]);assert.deepEqual(events,['add:0','change:2']);
  assert.equal(source.totalCount(),3);
});

test('all cached mail tabs stay quiet while hidden and perform one refresh on reactivation',()=>{
  for(const name of ['InboxPage','SentPage','StarredPage']){
    const source=fs.readFileSync(path.join(__dirname,'../mail/src/main/ets/pages',name+'.ets'),'utf8');
    const methods=source.slice(source.indexOf('  private onMailRevision'),source.indexOf('  private async refreshChanged'));
    const output={};vm.runInNewContext(ts.transpileModule('class Page {'+methods+'} exports.Page=Page;',{
      compilerOptions:{target:ts.ScriptTarget.ES2021,module:ts.ModuleKind.CommonJS}}).outputText,{exports:output,RefreshStatus:{Inactive:0}});
    let refreshed=0,patched=0;const page=new output.Page();Object.assign(page,{active:true,loaded:true,isVisible:false,dirty:false,lastRevision:0,mailRevision:1,
      history:{applyChangesAfter(){patched++;return false;},cancel(){}},syncHistory(){},refreshChanged(){refreshed++;},cancelSearch(){}});
    page.onMailRevision();assert.equal(refreshed,0,name);assert.equal(patched,0,name);assert.equal(page.dirty,true,name);
    page.isVisible=true;page.onVisibilityChanged();assert.equal(refreshed,1,name);assert.equal(patched,1,name);
  }
});
