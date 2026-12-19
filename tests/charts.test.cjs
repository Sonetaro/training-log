const test = require('node:test');
const assert = require('node:assert/strict');
const { harness } = require('./chart-helper.cjs');
const range = {from:'2026-12-01',to:'2027-02-01'};
const set = (date,kg,reps,bodyweight=false) => ({exercise:'テスト',date,kg,reps,bodyweight,user_id:'private'});
function records(rows) {
  return harness((name,{p_from,p_to})=>({data:rows.filter(s=>s.date>=p_from&&s.date<=p_to)}));
}
test('chart uses a stable UI resource without account data and a read-only tool',async()=>{
  const s=records([]);
  const {config,resource}=s;
  assert.equal(s.name,'show_my_training_chart');
  assert.equal(config.annotations.readOnlyHint,true);
  assert.equal(config._meta.ui.resourceUri,resource.uri);
  const {contents:[r]}=await resource.get();
  assert.equal(r.mimeType,'text/html;profile=mcp-app');
  assert.match(r.text,/ui\/notifications\/tool-result/);
  assert.doesNotMatch(r.text,/innerHTML|localStorage|fetch\(|<script src/);
  new Function(r.text.match(/<script>([\s\S]*?)<\/script>/)[1]);
  for(const input of [{user_id:'x'}, {from:'2026-02-30'}, {view:'write'}]){
    await assert.rejects(s.run({...range,view:'overview',...input}));
  }
});
test('full windows read each date once and do not request measurements',async()=>{
  const calls=[];
  const s=harness((name,args)=>{
    calls.push([name,args.p_from,args.p_to]);
    return {data:[set(args.p_from,60,5)]};
  });
  const result=await s.run({...range,view:'strength'});
  assert.deepEqual(calls,[
    ['read_my_workouts','2026-12-01','2026-12-31'],
    ['read_my_workouts','2027-01-01','2027-01-31'],
    ['read_my_workouts','2027-02-01','2027-02-01']
  ]);
  assert.deepEqual(result.structuredContent.panels[0].rows.map(r=>r.values),[[60,70],[60,70],[60,70]]);
  assert.doesNotMatch(JSON.stringify(result),/private/);
  assert.deepEqual(JSON.parse(result.content[0].text),result.structuredContent);
});
test('one rep, highest estimate, empty weeks and repeated sets match the app',async()=>{
  const rows=[set('2026-12-21',85,1),set(range.from,80,1),set(range.from,75,6),set(range.from,75,6)];
  const result=await records(rows).run({...range,view:'overview'});
  const [counts,volume,days,lift]=result.structuredContent.panels;
  assert.deepEqual(lift.rows.map(r=>r.values),[[80,90],[85,85]]);
  assert.match(lift.rows[0].detail,/75 kg × 6回/);
  assert.deepEqual(counts.rows.slice(0,4).map(r=>r.values[0]),[3,null,null,1]);
  assert.equal(days.rows[0].values[0],1);
  assert.equal(volume.rows[0].values[0],980);
  assert.equal(days.rows.at(-1).date,range.to);
});
test('bodyweight, assistance and additional weight stay separate',async()=>{
  const s=records([set(range.from,-10,9,true),set(range.from,undefined,6,true),set(range.from,5,3,true)]);
  const {panels}= (await s.run({...range,view:'overview'})).structuredContent;
  assert.equal(panels[0].rows[0].values[0],3);
  assert.equal(panels[1].rows[0].values[0],15);
  for(const [label,v] of [['自重',6],['補助 10 kg',9],['加重 5 kg',3]]){
    assert.deepEqual(panels.find(p=>p.title.includes(label)).rows[0].values,[v]);
  }
});
test('measurement permission, sparse values, and explicit comparison only',async()=>{
  let called=[];
  const s=harness((name,{p_from})=>{
    called.push(name);
    return {data:p_from!==range.from?[]:name==='read_my_measurements'?
      [{date:p_from,weight_kg:67,body_fat_pct:0,muscle_kg:null}]:[set(p_from,80,5)]};
  });
  const m=await s.run({...range,view:'measurements'});
  assert.deepEqual(m.structuredContent.panels.map(p=>p.title),['体重','体脂肪率']);
  assert.ok(called.every(c=>c==='read_my_measurements'));
  const pair=await s.run({...range,view:'compare',exercise:'テスト'});
  assert.deepEqual(pair.structuredContent.panels.map(p=>p.title),['テスト','体重']);
  const denied=await harness(()=>({error:{message:'private'}})).run({...range,view:'measurements'});
  assert.equal(denied.isError,true);
  assert.match(denied.content[0].text,/共有設定/);
  assert.doesNotMatch(JSON.stringify(denied),/private/);
});
test('invalid ranges, missing names, no data and failed chunks never produce partial charts',async()=>{
  const s=harness(()=>assert.fail());
  for(const input of [{to:'2026-11-30'},{to:'2028-01-01'},{view:'compare'}])
    assert.equal((await s.run({...range,view:'overview',...input})).isError,true);
  const absent=await records([set(range.from,50,5)]).run({...range,view:'strength',exercise:'別名'});
  assert.match(absent.content[0].text,/登録名/);
  assert.equal((await records([]).run({...range,view:'weekly'})).isError,true);
  const partial=await harness((_,p)=>p.p_from===range.from?{data:[set(range.from,30,6)]}:{error:true})
    .run({...range,view:'strength'});
  assert.equal(partial.isError,true);
  assert.equal(partial.structuredContent,undefined);
});

test('same request, separate users, same chart layout with isolated points',async()=>{
  const render=async kg=>{
    const client=records([set(range.from,kg,3),{...set(range.from,99,1),exercise:'別種目'}]);
    const input={...range,view:'strength',exercise:'テスト'};
    const first=await client.run(input);
    assert.deepEqual(first,await client.run(input));
    return {resource:await client.resource.get(),panel:first.structuredContent.panels[0]};
  };
  const a=await render(40), b=await render(60);
  assert.deepEqual(a.resource,b.resource);
  assert.deepEqual({...a.panel,rows:[]},{...b.panel,rows:[]});
  assert.deepEqual(a.panel.rows[0].values,[40,44]);
  assert.deepEqual(b.panel.rows[0].values,[60,66]);
});
