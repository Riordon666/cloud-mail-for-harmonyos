const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('../cloud-control-worker/node_modules/typescript');
const source = fs.readFileSync(path.join(__dirname, '../mail/src/main/ets/pages/DetailPage.ets'), 'utf8');
const textModule={exports:{}};
vm.runInNewContext(ts.transpileModule(fs.readFileSync(path.join(__dirname,'../mail/src/main/ets/common/MailBodyText.ets'),'utf8'),{
  compilerOptions:{target:ts.ScriptTarget.ES2021,module:ts.ModuleKind.CommonJS}}).outputText,{exports:textModule.exports});

// Run the actual page event handlers without pretending the Node harness renders ArkUI.
function method(start, next) {
  return source.slice(source.indexOf('  private ' + start), source.indexOf('  private ' + next));
}
function harness() {
  const events = []; let selected = 1; let active = true; let detailImpl; let readImpl;
  const item = (id, loaded = true) => ({id, unread:true, type:0, starred:false, detailLoaded:loaded,
    subject:'subject', body:'body', attList:[], copy() { return {...this, attList:[...this.attList]}; }});
  const methods = [method('async loadSelectedDetail', 'async syncOpenedRead'),
    method('async syncOpenedRead', 'requireCompleteDetail'), method('async forwardEmail', 'showToast')].join('\n');
  const code = ts.transpileModule('class Page {' + methods + '} exports.Page = Page;', {
    compilerOptions:{target:ts.ScriptTarget.ES2021,module:ts.ModuleKind.CommonJS}
  }).outputText;
  const output = {};
  class ApiException extends Error {}
  vm.runInNewContext(code, {exports:output, ApiException, MailBodyText:textModule.exports.MailBodyText, $r:key=>({id:key}),
    MailService:{loadDetail: async target => detailImpl ? detailImpl(target) : {...target,detailLoaded:true},
      markOpenedRead:async target => {events.push(['read',target.id]); return readImpl ? readImpl(target) : {...target,unread:false}; }},
    ComposeParams:class {constructor(to,cc,bcc,subject,body,type,id){Object.assign(this,{to,subject,body,type,id});}}
  });
  const page = new output.Page();
  Object.assign(page,{email:item(1),emailList:[item(1),item(2)], detailGeneration:0, actionInFlight:false,
    pathStack:{pushPathByName:(name,params)=>events.push(['navigate',name,params])},
    toast:{showDialog:async()=>{events.push(['confirm']); return {index:selected};}},
    isOriginalSession:()=>active, requireCompleteDetail:()=>active && page.email.detailLoaded,
    loadMailContent:()=>{}, updateImageConsent:()=>{}, setComposeOrigin:()=>{},
    getUIContext:()=>({getHostContext:()=>({resourceManager:{getStringSync:id=>id}})}),
    showToast:text=>events.push(['toast',text]), showRequestError:()=>events.push(['error'])});
  return {page,events,item,setActive:v=>{active=v;},setAnswer:v=>{selected=v;},
    setDetail:f=>{detailImpl=f;},setRead:f=>{readImpl=f;}};
}
test('cached mail and next/previous selection use the same read synchronization path', async () => {
  const h=harness(); await h.page.loadSelectedDetail();
  assert.equal(h.page.email.unread,false);
  h.page.email=h.page.emailList[1]; await h.page.loadSelectedDetail();
  assert.equal(h.page.email.unread,false);
  assert.deepEqual(h.events.filter(e=>e[0]==='read'),[['read',1],['read',2]]);
  const prev = method('prevEmail', 'nextEmail'); const next = method('nextEmail', 'async deleteEmail');
  assert.match(prev,/this\.loadSelectedDetail\(\)/); assert.match(next,/this\.loadSelectedDetail\(\)/);
});
test('summary must load successfully before it can be marked read', async () => {
  const h=harness(); h.page.email=h.item(1,false); h.setDetail(async()=>{throw new Error('offline');});
  await h.page.loadSelectedDetail(); assert.equal(h.events.some(e=>e[0]==='read'),false);
  assert.equal(h.page.email.unread,true); assert.notEqual(h.page.detailError,'');
});
test('late old selection detail does not mark or replace the newly selected email', async () => {
  const h=harness(); h.page.email=h.item(1,false); let finish;
  h.setDetail(target=>new Promise(resolve=>{finish=()=>resolve({...target,detailLoaded:true});}));
  const old=h.page.loadSelectedDetail(); h.page.email=h.item(2); await h.page.loadSelectedDetail();
  finish(); await old; assert.equal(h.page.email.id,2); assert.deepEqual(h.events.filter(e=>e[0]==='read'),[['read',2]]);
});
test('read synchronization failure retains readable detail and gives feedback', async () => {
  const h=harness(); h.setRead(async()=>{throw new Error('offline');}); await h.page.loadSelectedDetail();
  assert.equal(h.page.email.detailLoaded,true); assert.equal(h.page.email.unread,true);
  assert.equal(h.events.some(e=>e[0]==='toast'),true); assert.equal(h.page.detailError,'');
});
test('read acknowledgment merges only read state rather than rolling back a star action', async () => {
  const h=harness(); let finish; h.setRead(target=>new Promise(resolve=>{finish=()=>resolve({...target,unread:false});}));
  const pending=h.page.loadSelectedDetail(); h.page.email.starred=true; finish(); await pending;
  assert.equal(h.page.email.starred,true); assert.equal(h.page.email.unread,false);
});
test('forwarding attachments requires explicit body-only confirmation and can be cancelled', async () => {
  const h=harness(); h.page.email.attList=['document.pdf']; h.setAnswer(0); await h.page.forwardEmail();
  assert.deepEqual(h.events,[['confirm']]); assert.equal(h.page.actionInFlight,false);
  h.setAnswer(1); await h.page.forwardEmail(); assert.equal(h.events.at(-1)[0],'navigate');
  assert.equal(h.events.at(-1)[2].body,'body');
});
test('forward confirmation cannot navigate after account change or another active action', async () => {
  const h=harness(); h.page.email.attList=['file'];
  h.page.toast.showDialog=async()=>{h.setActive(false);return {index:1};};
  await h.page.forwardEmail(); assert.equal(h.events.some(e=>e[0]==='navigate'),false);
  h.setActive(true); h.page.actionInFlight=true; await h.page.forwardEmail(); assert.equal(h.events.length,0);
});
test('mail without attachments forwards directly', async () => {
  const h=harness(); await h.page.forwardEmail(); assert.equal(h.events.length,1); assert.equal(h.events[0][0],'navigate');
});

test('HTML-only mail is converted before filling the plain-text forward composer',async()=>{
  const h=harness();h.page.email.body='<p>Hello <b>reader</b></p>';h.page.email.htmlContent=h.page.email.body;
  await h.page.forwardEmail();assert.equal(h.events.at(-1)[2].body,'Hello reader');
});
