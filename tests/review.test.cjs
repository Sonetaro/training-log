const test = require('node:test');
const assert = require('node:assert/strict');
const review = require('../review.js');
const model = require('../model.js');
const { chatCallback } = require('../consent.js');
const fs = require('node:fs');
const vm = require('node:vm');

test('review periods use calendar days across months and omit all account fields', () => {
  assert.deepEqual(review.dates('week', model, '2027-01-03'), ['2026-12-28','2027-01-03']);
  assert.deepEqual(review.dates('last', model, '2027-01-04'), ['2026-12-28','2027-01-03']);
  assert.deepEqual(review.dates('28', model, '2027-01-04'), ['2026-12-08','2027-01-04']);
  const row = {date:'2026-12-11',menu:'A',exercise:'懸垂',set:1,reps:8,bodyweight:true,email:'private',user_id:'private'};
  const text = review.report([row, {...row, set:2,kg:5,time:'2026-12-11T00:04:00Z'}],row.date,row.date);
  assert.match(text,/自重 × 8回\n/);
  assert.match(text,/自重 \+5kg × 8回  09:04/);
  assert.doesNotMatch(text,/private|undefined/);
});

function ui() {
  const els = {};
  return id => els[id] ||= {hidden:true, value:'', focus(){}};
}
test('delayed results cannot survive closing or switching accounts', async () => {
  const el = ui();
  let user = 'a', resolve;
  const controller = review.create({element:el, config:{url:'https://example.test'}, model, owner:()=>user,
    request:(id, path, init) => {
      assert.equal(id,'a');
      assert.equal(path,'rpc/read_my_workouts');
      assert.deepEqual(Object.keys(JSON.parse(init.body)),['p_from','p_to']);
      return new Promise(ok=>{resolve=ok;});
    }});
  for (const action of [()=>{user='b';},()=>controller.reset()]) {
    user='a';
    el('review').open=true;
    const pending=el('review').ontoggle();
    action();
    resolve([{date:model.dateKey(),exercise:'private'}]);
    await pending;
    assert.equal(el('reviewText').value,'');
    assert.equal(el('reviewResult').hidden,true);
  }
});

test('consent checks both callbacks and requests only explicit decisions', async () => {
  const callback='https://chatgpt.com/connector/oauth/cb_1';
  assert.ok(chatCallback(callback));
  assert.ok(chatCallback('https://chatgpt.com/connector_platform_oauth_redirect'));
  for (const bad of ['https://chatgpt.com.example.org/connector/oauth/a','https://chatgpt.com/other','http://chatgpt.com/connector/oauth/abc','javascript:void(0)']) assert.equal(chatCallback(bad),false);
  for (const [uri,button,returned] of [[callback,'deny',callback],[callback,'allow',callback],[callback,'allow','https://example.org'],['https://example.org','allow',callback]]) {
    const el=ui(), id='12345678-1234-1234-1234-123456789abc';
    let called, destination;
    const user={id:'a',email:'a@example.invalid'};
    const auth={
      signInWithOtp:async opts=>{assert.equal(opts.options.shouldCreateUser,false);return {};},
      verifyOtp:async()=>({data:{session:{user}}}),
      oauth:{getAuthorizationDetails:async()=>({data:{user,client:{id:'client'},authorization_id:id,redirect_uri:uri}})}
    };
    for (const name of ['approve','deny']) auth.oauth[name+'Authorization']=async (value,opts)=>{
      assert.equal(value,id);assert.equal(opts.skipBrowserRedirect,true);
      called=name;return {data:{redirect_url:returned+'?state=example&'+(name==='approve'?'code=test':'error=access_denied')}};
    };
    const window={};window.top=window;
    vm.runInNewContext(fs.readFileSync(require.resolve('../consent.js'),'utf8'),{
      window,URLSearchParams,URL,document:{getElementById:el},location:{search:'?authorization_id='+id,replace:url=>{destination=url;}},
      TrainingCloudConfig:{},supabase:{createClient:()=>({auth,rpc:async()=>({data:called==='approve'?[{client:'client',consent:'grant',enabled:true}]:[]})})},setTimeout(){}});
    const event={preventDefault(){}};
    el('email').value=user.email;
    await el('login').onsubmit(event);
    await el('verify').onsubmit(event);
    assert.equal(called,undefined);
    await el(button).onclick();
    assert.equal(called,uri!==callback ? undefined : button==='allow' ? 'approve' : 'deny');
    assert.equal(destination,uri===callback && returned===callback ? callback+'?state=example&'+(button==='allow'?'code=test':'error=access_denied') : undefined);
  }
});

test('settings group connections, with manual review available only inside help',()=>{
  const html=require('node:fs').readFileSync(require.resolve('../index.html'),'utf8');
  const settings=html.slice(html.indexOf('<section id="settings"'),html.indexOf('</main>'));
  assert.match(settings,/<section id="settings" hidden>\s*<details id="trainingMenus">/);
  assert.match(settings,/<details id="connections">[\s\S]*?<details id="connectionHelp">[\s\S]*?<details id="review">/);
  assert.match(settings,/<details id="connectionHelp">[\s\S]*?<details id="chartHelp">[\s\S]*?show_my_training_chart.*体組成は含めない/);
  const help=settings.match(/<details id="menuHelp">([\s\S]+?)<\/details>/)[1];
  assert.match(help,/ツールを更新/);
  assert.match(help,/read_my_menu.*推測せず.*preview_my_menu.*apply_my_menu.*保存はしない/);
  assert.doesNotMatch(html,/id="(menuAccess|bodySharing)"|ChatGPTを開く/);
  assert.doesNotMatch(html.slice(html.indexOf('<dialog id="cloudDialog"')), /id="(review|connections)"/);
});
