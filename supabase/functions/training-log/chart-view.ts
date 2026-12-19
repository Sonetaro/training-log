// The resource is shared and cacheable. Personal data arrives only from the host.
export const chartHTML = String.raw`<!doctype html>
<html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<style>
:root{color-scheme:light dark;--fg:#192820;--sub:#53645c;--rule:#dce4df;--main:#146b4a;--alt:#5066bc;--paper:#fff}
@media(prefers-color-scheme:dark){:root{--fg:#edf5f2;--sub:#afc2ba;--rule:#394740;--main:#67d3a9;--alt:#acbaff;--paper:#17201e}}
*{box-sizing:border-box}body{margin:0;background:var(--paper);color:var(--fg);font:14px/1.5 -apple-system,BlinkMacSystemFont,"Hiragino Sans",sans-serif;font-variant-numeric:tabular-nums}
main{max-width:820px;padding:16px;margin:auto}header,.keys,.data{display:flex;gap:6px 14px;flex-wrap:wrap;align-items:baseline}
header{justify-content:space-between;margin-bottom:12px}small,footer,summary{color:var(--sub);font-size:12px}
select{width:100%;padding:9px;border-radius:7px;border:1px solid var(--rule);font:inherit;font-size:16px;color:inherit;background:var(--paper)}
h2{margin:14px 0 6px;font-size:17px;font-weight:600;overflow-wrap:anywhere}
section+section{border-top:1px solid var(--rule);margin-top:14px}
.keys{font-size:12px}.keys span:before{display:inline-block;content:"";width:9px;height:9px;margin-right:6px;border-radius:50%;background:var(--main)}
.keys span+span:before{background:var(--alt);border-radius:0}
svg{width:100%;display:block;touch-action:pan-y;color:var(--sub);font-size:11px;cursor:crosshair}
.data{margin-top:6px}.data b{font-weight:600}.data span{font-size:15px;font-weight:600;color:var(--main)}.data span+span{color:var(--alt)}
footer{min-height:18px;margin-top:4px}details{margin-top:10px}summary{padding:6px 0;cursor:pointer}table{width:100%;border-collapse:collapse;font-size:12px}th,td{text-align:right;padding:6px 2px;border-bottom:1px solid var(--rule)}th:first-child,td:first-child{text-align:left}
</style></head><body><main id="root">記録を読み込んでいます…</main>
<script>
'use strict';
const root=document.getElementById('root'), day=86400000, inks=['var(--main)','var(--alt)'];
function add(parent,tag,value,cls){
  const el=document.createElement(tag);
  if(value!=null)el.textContent=value;
  if(cls)el.className=cls;
  parent.append(el); return el;
}
function mark(svg,name,attrs,value){
  const el=document.createElementNS('http://www.w3.org/2000/svg',name);
  for(const k in attrs)el.setAttribute(k,attrs[k]);
  if(value!=null)el.textContent=value;
  svg.append(el);return el;
}
const fmt=v=>v==null?'—':v.toLocaleString('ja-JP',{maximumFractionDigits:5});
const dateLabel=d=>d.slice(5).replace('-','/');
let resize, previous;
function render(data){
  if(!data||data.format!=='training-chart-v1'||!data.panels?.length||data===previous)return;
  previous=data;
  if(resize)resize.disconnect();
  root.replaceChildren();
  const head=add(root,'header');
  add(head,'strong','トレーニング記録');
  add(head,'small',data.from.replaceAll('-','/')+' 〜 '+data.to.replaceAll('-','/'));
  const paired=data.view==='compare', panels=paired?data.panels.slice(0,-1):data.panels;
  const select=add(root,'select'); select.setAttribute('aria-label','グラフを選択');
  panels.forEach((p,i)=>{add(select,'option',p.title).value=i});
  select.hidden=panels.length===1;
  const charts=add(root,'div');
  function show(){
    if(resize)resize.disconnect();
    charts.replaceChildren();
    const chosen=[panels[select.selectedIndex]];
    if(paired)chosen.push(data.panels.at(-1));
    const paint=chosen.map(p=>panel(charts,p,data.from,data.to));
    let last=0;
    resize=new ResizeObserver(()=>{
      if(charts.clientWidth!==last){last=charts.clientWidth;paint.forEach(f=>f())}
    });
    resize.observe(charts);
    paint.forEach(f=>f());
  }
  select.onchange=show;show();
}
function panel(parent,p,from,to){
  const box=add(parent,'section'), rows=p.rows, bars=p.style==='bar';
  add(box,'h2',p.title+'（'+p.unit+'）');
  const keys=add(box,'div',null,'keys');
  if(p.labels.length>1)p.labels.forEach(l=>add(keys,'span',l));
  const svg=mark(box,'svg',{height:212,role:'slider',tabindex:0,'aria-label':p.title+'の日付','aria-valuemin':1,'aria-valuemax':rows.length});
  const output=add(box,'div',null,'data');output.setAttribute('aria-live','polite');
  const note=add(box,'footer');
  const details=add(box,'details');add(details,'summary',bars?'週別の数値を見る':'日別の数値を見る');
  const table=add(details,'table'), tr=add(add(table,'thead'),'tr');
  for(const s of [bars?'週の開始日':'日付',...p.labels])add(tr,'th',s);
  const body=add(table,'tbody');
  rows.forEach(r=>{const line=add(body,'tr');[r.date,...r.values.map(fmt)].forEach(v=>add(line,'td',v))});
  let selected=rows.findLastIndex(r=>r.values.some(v=>v!=null));
  const max=Math.max(...rows.flatMap(r=>r.values).filter(v=>v!=null)), low=Math.min(...rows.flatMap(r=>r.values).filter(v=>v!=null));
  const range=Math.max(1,max-low);
  const bottom=bars?0:Math.max(0,Math.floor(low-range*.18));
  const rawStep=(max+range*.10-bottom)/4;
  const base=Math.pow(10,Math.floor(Math.log10(rawStep)));
  const step=Math.max(p.unit==='回'||p.unit==='日'||p.unit==='セット'?1:0.1,
    [1,1.25,1.5,2,2.5,3,4,5,6,8,10].find(n=>n*base>=rawStep)*base);
  const top=bottom+4*(p.unit==='回'||p.unit==='日'||p.unit==='セット'?Math.ceil(step):step);
  const y=v=>180-(v-bottom)/(top-bottom)*155;
  const start=Date.parse(from),end=Date.parse(to);
  let x,focus;
  function choose(i){
    selected=Math.max(0,Math.min(rows.length-1,i));
    const r=rows[selected],q=x(selected);
    focus.replaceChildren();
    mark(focus,'line',{x1:q,x2:q,y1:15,y2:180,stroke:'currentColor','stroke-dasharray':'2 3'});
    output.replaceChildren();
    add(output,'b',bars?r.detail: r.date.replaceAll('-','/'));
    r.values.forEach((v,k)=>{
      if(v!==null&&!bars)mark(focus,'circle',{cx:q,cy:y(v),r:6,fill:'none',stroke:inks[k],'stroke-width':2});
      add(output,'span',(p.labels.length>1?p.labels[k]+' ':'')+(v==null?'記録なし':fmt(v)+' '+p.unit))
    });
    note.textContent=bars?'月曜始まり · 期間内のみ集計':r.detail;
    svg.setAttribute('aria-valuenow',selected+1);
    svg.setAttribute('aria-valuetext',output.textContent);
  }
  function draw(){
    const w=box.clientWidth;if(!w)return;
    svg.replaceChildren();
    const left=String(Math.floor(top)).length>4?61:43,right=w-19,width=right-left;
    x=i=>left+width*(bars?(i+.5)/rows.length:(end===start ? .5 : (Date.parse(rows[i].date)-start)/(end-start)));
    for(let i=0;i<=4;i++){
      const v=bottom+(top-bottom)*i/4,h=y(v);
      mark(svg,'line',{x1:left,x2:right,y1:h,y2:h,stroke:'var(--rule)'});
      mark(svg,'text',{x:left-7,y:h+4,fill:'currentColor','text-anchor':'end'},fmt(Number(v.toFixed(2))));
    }
    const n=Math.min(bars?rows.length:1+(end-start)/day,Math.max(2,Math.floor(width/60)));
    for(let i=0;i<n;i++){
      const f=n===1 ? .5 : i/(n-1),j=Math.round((rows.length-1)*f);
      const d=bars?rows[j].date:new Date(start+Math.round((end-start)*f/day)*day).toISOString().slice(0,10);
      mark(svg,'text',{x:bars?x(j):left+width*f,y:200,fill:'currentColor','text-anchor':'middle'},dateLabel(d));
    }
    p.labels.forEach((label,k)=>{
      const color=inks[k], points=[];
      rows.forEach((r,i)=>{const v=r.values[k];if(v==null)return;
        const u=x(i),h=y(v);points.push(u+','+h);
        if(bars){
          const bw=Math.min(44,width/rows.length*.7);
          mark(svg,'rect',{x:u-bw/2,y:h,width:bw,height:180-h,rx:Math.min(3,bw/4),fill:color});
        }else if(k===0)mark(svg,'circle',{cx:u,cy:h,r:3,fill:color});
        else mark(svg,'rect',{x:u-3,y:h-3,width:6,height:6,fill:color});
      });
      if(!bars)mark(svg,'polyline',{points:points.join(' '),stroke:color,'stroke-width':2,'stroke-dasharray':k?'5 3':'none',fill:'none'});
    });
    focus=mark(svg,'g',{});choose(selected);
  }
  svg.onpointerdown=svg.onpointermove=e=>{
    if(e.type==='pointermove'&&e.pointerType!=='mouse'&&!e.buttons)return;
    const px=e.clientX-svg.getBoundingClientRect().left;
    choose(rows.reduce((best,_,i)=>Math.abs(x(i)-px)<Math.abs(x(best)-px)?i:best,0));
  };
  svg.onkeydown=e=>{
    const i={ArrowLeft:selected-1,ArrowRight:selected+1,Home:0,End:rows.length-1}[e.key];
    if(i!==undefined){e.preventDefault();choose(i)}
  };
  return draw;
}
const send=msg=>parent.postMessage({jsonrpc:'2.0',...msg},'*');
if(parent!==window){
  let ready=false;
  window.addEventListener('message',e=>{
    const msg=e.data;
    if(e.source!==parent||msg?.jsonrpc!=='2.0')return;
    if(msg.id===1&&msg.result&&!ready){
      ready=true;send({method:'ui/notifications/initialized',params:{}});
      new ResizeObserver(()=>send({method:'ui/notifications/size-changed',params:{height:root.offsetHeight}})).observe(root);
    }
    if(msg.method==='ui/notifications/tool-result'){
      if(msg.params?.isError)root.textContent='記録を表示できません。';
      else render(msg.params?.structuredContent);
    }
  });
  send({id:1,method:'ui/initialize',params:{appInfo:{name:'training-log',version:'1.0.0'},appCapabilities:{},protocolVersion:'2026-01-26'}});
}
window.addEventListener('openai:set_globals',e=>render(e.detail?.globals?.toolOutput));
render(window.openai?.toolOutput);
</script></body></html>`
