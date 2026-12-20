'use strict';

const TrainingFitbit = (() => {
  const key='training-fitbit-link-v1';
  const encode = bytes => btoa(String.fromCharCode(...bytes)).replaceAll('+','-').replaceAll('/','_').replace(/=+$/,'');
  const nonce = () => encode(crypto.getRandomValues(new Uint8Array(32)));
  const errors = {
    setup:'Google側の接続設定がまだ完了していません。',
    reauthorize:'認証の有効期限が切れました。接続を解除し、もう一度接続してください。',
    google_permission:'Google Healthの利用設定と睡眠・健康指標の許可を確認してください。',
    google_data:'Google HealthでFitbitの同期とデータを確認してください。',
    limited:'取得上限に達しました。しばらく待ってお試しください。',
    unauthorized:'ログイン状態を確認してください。',
    disconnected:'接続が解除されています。設定を開き直してください。',
    connected:'接続済みです。設定を開き直してください。',
    forbidden:'現在このアカウントでは利用できません。',
  };
  const explain = err => errors[err.message] || '接続を確認できません。通信状態を確認してもう一度お試しください。';
  function create(el, request, notify) {
    const panel=el('fitbit'), status=el('fitStatus'), info=el('fitMessage'), summary=el('fitSummary');
    let epoch=0, user=null, busy=false;
    const time = value => new Date(value).toLocaleString('ja-JP');
    function lock(value) {
      busy=value;
      for (const b of panel.querySelectorAll('button')) b.disabled=value;
    }
    function reset() {
      ++epoch;
      user=null; busy=false;
      panel.hidden=true; panel.open=false;
      status.textContent=info.textContent=summary.textContent='';
      el('fitStart').hidden=el('fitActive').hidden=true;
    }
    async function load(owner) {
      if (!owner || busy) return;
      const id=++epoch;
      user=owner;
      try {
        const data=await request(owner,{action:'status'});
        if (id!==epoch) return;
        panel.hidden=false;
        el('fitStart').hidden=!data.ready || data.connected;
        el('fitActive').hidden=!data.connected;
        summary.textContent=data.connected?'接続済み':data.ready?'接続する':'準備中';
        const metrics=[data.sleep?'睡眠':'',data.vitals?'心拍数・心拍変動':''].filter(Boolean).join('、');
        status.textContent=data.connected ? metrics+'に接続済み（'+time(data.connectedAt)+'）'+
          (data.checkedAt?'　最終確認 '+time(data.checkedAt):'')+(data.validUntil?'　認証期限 '+time(data.validUntil):'') :
          data.ready?'Fitbitを同期している個人用Googleアカウントを選択してください。':errors.setup;
        lock(false);
      } catch (error) {
        if (id!==epoch) return;
        if (error.message==='forbidden') reset();
        else if (!panel.hidden) { summary.textContent='要確認'; info.textContent=explain(error); lock(false); }
      }
    }
    async function run(action,params={}) {
      if (!user || busy) return;
      const id=epoch, owner=user;
      lock(true);
      info.textContent='確認中…';
      try {
        if (action==='authorize') {
          const state=nonce(), verifier=nonce();
          const challenge=encode(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(verifier))));
          if (id!==epoch) return;
          const {url}=await request(owner,{action,state,challenge});
          if (id!==epoch) return;
          if (new URL(url).origin!=='https://accounts.google.com') throw Error();
          sessionStorage.setItem(key,JSON.stringify({state,verifier,owner,at:Date.now()}));
          location.assign(url);
          return;
        }
        const result=await request(owner,{action,...params});
        if (id!==epoch) return;
        info.textContent=action==='check' ? '直近7日間の取得に成功しました。睡眠 '+result.sleepDays+'日、安静時心拍 '+result.heartDays+'日、心拍変動 '+result.hrvDays+'日。'+
          (!result.days?' 測定値がありません。Fitbitを同期してください。':'') :
          result.revoked?'Fitbit連携を解除しました。':'アプリの連携を解除しました。Googleアカウントでもアクセス権を削除してください。';
        lock(false);
        await load(owner);
        if (owner===user && action==='disconnect') notify();
      } catch (error) {
        if (id===epoch) {
          if (error.message==='reauthorize') summary.textContent='再接続が必要';
          info.textContent=explain(error);
        }
      }
      finally { if(id===epoch) lock(false); }
    }
    el('fitConnect').onclick=()=>run('authorize');
    el('fitCheck').onclick=()=>{
      const to=TrainingModel.dateKey();
      return run('check',{from:TrainingModel.shiftDate(to,-6),to});
    };
    el('fitOff').onclick=()=>{
      if (confirm('Fitbitの接続とすべてのChatGPTへの健康データ共有を解除しますか？ 筋トレの記録は残ります。')) return run('disconnect');
    };
    return {load,reset};
  }

  async function complete() {
    const params=new URLSearchParams(location.search);
    history.replaceState(null,'',location.pathname);
    const result=document.getElementById('fitResult');
    try {
      const pending=JSON.parse(sessionStorage.getItem(key)||'null');
      sessionStorage.removeItem(key);
      if (!pending || !params.get('state') || pending.state!==params.get('state') || Date.now()-pending.at>600000 || window.top!==window) {
        result.textContent='同じブラウザでアプリにログインし、設定から10分以内に接続してください。'; return;
      }
      if (params.has('error') || !params.get('code')) { result.textContent='Googleでの許可が完了しませんでした。'; return; }
      const config=TrainingCloudConfig;
      const client=supabase.createClient(config.url,config.publishableKey,{auth:{
        storageKey:'ab-training-auth-'+new URL(config.url).hostname,detectSessionInUrl:false,
        autoRefreshToken:false,persistSession:true,flowType:'pkce',
      }});
      const {data:{session}}=await client.auth.getSession();
      if (!session || session.user.id!==pending.owner) throw Error('unauthorized');
      const response=await fetch(config.url+'/functions/v1/fitbit',{
        method:'POST',redirect:'error',cache:'no-store',
        headers:{'Content-Type':'application/json',apikey:config.publishableKey,Authorization:'Bearer '+session.access_token},
        body:JSON.stringify({action:'connect',code:params.get('code'),verifier:pending.verifier}),
      });
      const data=await response.json();
      if (!response.ok || !data.ok) throw Error(data.error);
      result.textContent='接続しました。アプリの「設定」→「連携」→「Fitbit」で「接続を確認」を押してください。共有先は「連携」の「ChatGPT」で選べます。';
    } catch (error) { result.textContent=explain(error); }
  }
  return {create,complete};
})();
if (typeof document!=='undefined' && document.getElementById('fitResult') && typeof TrainingCloudConfig!=='undefined' && location.pathname.endsWith('/fitbit.html')) void TrainingFitbit.complete();
if (typeof module!=='undefined') module.exports=TrainingFitbit;
