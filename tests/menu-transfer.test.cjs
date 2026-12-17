const test=require('node:test');
const assert=require('node:assert/strict');
const model=require('../model.js');
const config=require('../config.js');
const transfer=require('../menu-transfer.js');
const state={owner:'private-id',revision:3,menus:config.menus,history:['private-record'],body:['private-measurement']};
const copy=transfer.snapshot(model,state);
const reply=()=>JSON.parse(copy.text.split('\n').at(-1));
const read=doc=>transfer.preview(model,copy,state,JSON.stringify(doc));

test('copy excludes account, measurements and logs, preview includes additions and deletions',()=>{
  assert.doesNotMatch(copy.text,/private-/);
  const doc=reply();
  assert.throws(()=>read(doc),/同じ/);
  doc.menus.pop();
  doc.menus.push({id:'new1',label:'補助',exercises:[['懸垂',2,true,12.5]]});
  doc.menus[0].exercises[0][1]=5;
  doc.rotation=['new1','B','A','B'];
  const result=transfer.preview(model,copy,state,'```json\n'+JSON.stringify(doc)+'\n```');
  assert.match(result.diff,/削除　A脚/);
  assert.match(result.diff,/変更前.*[\s\S]+変更後/);
  assert.match(result.diff,/追加　補助[\s\S]+12.5/);
  assert.match(result.menus.rotation[0],/^M[0-9a-f]{32}$/);
  assert.equal(model.validMenus(result.menus),true);
  assert.equal(state.menus.A.exercises[0][1],4);
});
test('reject mismatched account, revision, expiry, ref and invalid or unrelated fields',()=>{
  for (const changed of [{owner:'other'},{revision:4},{menus:{...state.menus,rotation:['A']}}])
    assert.throws(()=>transfer.current(model,copy,{...state,...changed}),/コピー元/);
  assert.throws(()=>transfer.current(model,{...copy,expires:0},state),/15分/);
  for(const edit of [
    d=>d.ref='different',d=>d.history=[],d=>d.menus[0].id='__proto__',
    d=>d.rotation=['unknown'],d=>d.menus[0].exercises[0][1]=31,
    d=>d.menus[0].exercises[0].push(5),d=>d.menus[1].label=d.menus[0].label,
    d=>d.menus[0].exercises[0][0]='bad\nname',d=>d.menus[0].exercises[0][2]='true'
  ]){
    const doc=reply();doc.menus[1].label='changed';edit(doc);
    assert.throws(()=>read(doc));
  }
});
test('only reviewed text saves once, changes during sync and logout invalidate preview',async t=>{
  const elements={},el=id=>elements[id]??={};
  let source=state,text,sync=async()=>{},writes=0;
  t.mock.method(model,'uid',()=> 'abcd1234-0000-0000-0000-000000000000');
  const descriptor=Object.getOwnPropertyDescriptor(globalThis,'navigator');
  Object.defineProperty(globalThis,'navigator',{configurable:true,value:{clipboard:{writeText:async value=>{text=value;}}}});
  t.after(()=>{if(descriptor) Object.defineProperty(globalThis,'navigator',descriptor);else delete globalThis.navigator;});
  const controller=transfer.create({el,model,state:()=>source,sync:()=>sync(),save:()=>{writes++;return true;}});
  await el('copyMenus').onclick();
  const doc=JSON.parse(text.split('\n').at(-1));
  doc.menus[0].label='New';
  el('menuReply').value=JSON.stringify(doc);
  el('previewReply').onclick();
  assert.match(el('menuDiff').textContent,/New/);
  assert.equal(writes,0);
  el('menuReply').oninput();
  await el('applyReply').onclick();
  assert.equal(writes,0);
  el('previewReply').onclick();
  sync=async()=>{source={...state,revision:4};};
  await el('applyReply').onclick();
  assert.equal(writes,0);
  source=state;
  el('previewReply').onclick();
  sync=async()=>controller.reset();
  await el('applyReply').onclick();
  assert.equal(el('menuReply').value,'');
  assert.equal(writes,0);
  sync=async()=>{};
  await el('copyMenus').onclick();
  el('menuReply').value=JSON.stringify(doc);
  el('previewReply').onclick();
  await el('applyReply').onclick();
  await el('applyReply').onclick();
  assert.equal(writes,1);
});
