/* ---------- departures: everyone who flies to a city in a date range — direct, or with a change on the way ----------
   Direct: the KAPAK destination of his departure is that city. With a change: he flies somewhere else (Istanbul, Almaty…),
   but his home city is that one — from the voucher (HORS-AST-…), the airport he arrived from, or the list's comment.
   Guests of the group lists whose KAPAK day is not uploaded yet are found by the return date and flight of the list. */
const DF_ALIAS={NQZ:['NQZ','TSE','AST','ASTANA','АСТАНА','NUR SULTAN','НУР-СУЛТАН','НУРСУЛТАН'],ALA:['ALA','ALMATY','АЛМАТЫ','ALM'],FRU:['FRU','BISHKEK','БИШКЕК','BSK'],
  CIT:['CIT','SHYMKENT','ШЫМКЕНТ','SHY'],KGF:['KGF','KARAGANDA','KARAGANDY','КАРАГАНДА','KGA'],OSS:['OSS','OSH','ОШ'],AKX:['AKX','AKTOBE','АКТОБЕ'],GUW:['GUW','ATYRAU','АТЫРАУ'],
  PLX:['PLX','SEMEY','СЕМЕЙ'],UKK:['UKK','OSKEMEN','УСТЬ-КАМЕНОГОРСК','ОСКЕМЕН'],PWQ:['PWQ','PAVLODAR','ПАВЛОДАР'],KSN:['KSN','KOSTANAY','КОСТАНАЙ'],TAS:['TAS','TASHKENT','ТАШКЕНТ'],
  SCO:['SCO','AKTAU','АКТАУ'],URA:['URA','URALSK','УРАЛЬСК'],DMB:['DMB','TARAZ','ТАРАЗ'],KZO:['KZO','KYZYLORDA','КЫЗЫЛОРДА'],GYD:['GYD','BAKU','БАКУ'],TBS:['TBS','TBILISI','ТБИЛИСИ']};
const dfU=s=>String(s||'').toLocaleUpperCase('tr').replace(/İ/g,'I').replace(/\s+/g,' ').trim();
// the airport codes and the words of a city typed by the user ("астана", "NQZ", "Ast")
function dfCity(q){const Q=dfU(q).replace(/Ё/g,'Е');if(Q.length<2)return null;const codes=new Set();
  const all=new Set([...Object.keys(CITY),...Object.keys(DF_ALIAS)]);
  all.forEach(c=>{const name=dfU(CITY[c]||'');const al=DF_ALIAS[c]||[];if(c===Q||Q.length>=3&&(name.startsWith(Q)||al.some(a=>dfU(a).startsWith(Q))))codes.add(c)});
  // airports of the same city ("Астана" = NQZ and TSE)
  [...codes].forEach(c=>{const n=CITY[c];if(n)Object.keys(CITY).forEach(k=>{if(CITY[k]===n)codes.add(k)})});
  if(!codes.size)return null;const words=new Set();codes.forEach(c=>{words.add(c);(DF_ALIAS[c]||[]).forEach(a=>words.add(dfU(a)))});
  return {codes,words,name:CITY[[...codes][0]]||q}}
function dfSearch(a,b,q){const C=dfCity(q);if(!C)return null;const out=new Map();
  // every loaded KAPAK day with its date (dayIso knows the year)
  const days=Object.keys(DAYS||{}).map(k=>{const d=DAYS[k];if(!d)return null;let iso='';try{iso=dayIso(k)}catch(e){iso=d.iso||''}return iso?{d,iso}:null}).filter(Boolean);
  // where every guest came from (arrivals), and where every flight goes (departures) — from all loaded KAPAK days
  const cameFrom=new Map(),flTo=new Map();
  days.forEach(({d})=>{(d.arr||[]).forEach(g=>(g.p||[]).forEach(p=>{if(p&&p[1]&&g.org)cameFrom.set(fdKey(p[1]),g.org)}));(d.dep||[]).forEach(g=>{if(g.fl&&g.dest)flTo.set(normFl(g.fl),g.dest)})});
  const gxBy=new Map();tours().forEach(t=>(t.gx||[]).forEach(x=>{if(!x.gone&&x.n)gxBy.set(fdKey(x.n),{x,t})}));
  const home=k=>{const G=gxBy.get(k);const why=[];
    if(G){const v=dfU(G.x.v).split(/[-\s/]+/);if(v.some(w=>C.words.has(w)))why.push('ваучер '+G.x.v);
      const c=dfU(G.x.c);if([...C.words].some(w=>w.length>=4&&c.includes(w)))why.push('в списке');}
    const o=cameFrom.get(k);if(o&&C.codes.has(o))why.push('прилетел из '+(CITY[o]||o));
    return why};
  // 1) KAPAK departures in the range
  days.filter(x=>x.iso>=a&&x.iso<=b).forEach(({d,iso})=>(d.dep||[]).forEach(g=>(g.p||[]).forEach(p=>{if(!p||!p[1])return;const k=fdKey(p[1]);
    const direct=C.codes.has(g.dest);const why=direct?[]:home(k);if(!direct&&!why.length)return;
    out.set(k+'|'+iso,{k,n:p[1],iso,t:g.t,fl:normFl(g.fl),dest:g.dest,direct,why,h:g.h,pu:g.pu,g:g.g,v:g.v,src:'kapak'})})));
  // 2) group lists: return date in the range, KAPAK of that day not loaded or the guest not in it
  gxBy.forEach(({x,t},k)=>{if(!x.rd||x.rd<a||x.rd>b||out.has(k+'|'+x.rd))return;const dest=flTo.get(normFl(x.rf||''))||'';
    const direct=!!dest&&C.codes.has(dest);const why=direct?[]:home(k);if(!direct&&!why.length)return;
    out.set(k+'|'+x.rd,{k,n:x.n,iso:x.rd,t:x.rt||'',fl:normFl(x.rf||''),dest,direct,why,h:'',pu:'',g:'',v:'',phone:x.phone,src:'list'})});
  const L=[...out.values()].map(r=>{const G=gxBy.get(r.k);if(G){r.phone=r.phone||G.x.phone;r.org=G.t}return r}).sort((x,y)=>x.iso.localeCompare(y.iso)||String(x.t).localeCompare(String(y.t))||x.n.localeCompare(y.n));
  return {C,L}}
function dfRender(){const el=$('#dfRes');if(!el)return;const a=$('#dfA').value,b=$('#dfB').value||a,q=$('#dfQ').value;
  if(!a||!q.trim()){el.innerHTML='<p class="hint">Выберите даты и напишите город — «Астана», «NQZ», «Алматы»…</p>';return}
  const R=dfSearch(a<=b?a:b,a<=b?b:a,q);if(!R){el.innerHTML='<p class="hint">Не знаю такой город. Напишите по-русски или код аэропорта (NQZ, ALA, FRU…).</p>';return}
  const {C,L}=R;const nd=L.filter(r=>r.direct).length;const fam=new Set(L.map(r=>(r.phone||'').replace(/\D/g,'')||r.k)).size;
  if(!L.length){el.innerHTML=`<p class="hint">В ${esc(C.name)} в эти дни никого не нашёл — ни напрямую, ни с пересадкой (по загруженным KAPAK и спискам групп).</p>`;return}
  const by=new Map();L.forEach(r=>{if(!by.has(r.iso))by.set(r.iso,[]);by.get(r.iso).push(r)});
  el.innerHTML=`<p><b>${L.length}</b> гостей летят в ${esc(C.name)} · ✈ напрямую <b>${nd}</b> · 🔁 с пересадкой <b>${L.length-nd}</b> · семей ~${fam}
      <button type="button" class="btn sm" data-dfcopy>📋 Копировать для WhatsApp</button></p>
    ${[...by].map(([iso,rs])=>`<h4 class="df-d">${isoDM(iso)}.${iso.slice(0,4)} · ${rs.length} чел.</h4><div class="df-l">${rs.map(r=>`<div class="df-r ${r.direct?'dir':'chg'}">
      <span class="df-w">${r.direct?'✈ напрямую':`🔁 через ${esc(CITY[r.dest]||r.dest||'?')}`}</span>
      <b>${esc(r.n)}</b>
      <span class="hint">${esc(r.fl||'рейс ?')}${r.t?' · '+esc(r.t):''}${r.pu?' · сбор '+esc(r.pu):''}${r.h?' · '+esc(r.h):''}${r.g?' · гид '+esc(r.g):''}${r.v?' · '+esc(r.v):''}</span>
      ${r.org?`<span class="hint">👤 организатор ${esc(r.org.guide||'')} · 🚌 ${esc(r.org.bus||'')}</span>`:''}
      ${r.phone?`<a href="tel:${esc(String(r.phone).replace(/[^\d+]/g,''))}">📞 ${esc(r.phone)}</a>`:''}
      ${r.why.length?`<span class="hint">· ${esc(r.why.join(', '))}</span>`:''}${r.src==='list'?' <span class="chip">по списку группы, KAPAK ещё нет</span>':''}</div>`).join('')}</div>`).join('')}`;
  el.querySelector('[data-dfcopy]').onclick=()=>copy([`✈ ${C.name} · ${isoDM(a)}–${isoDM(b)} · ${L.length} чел. (напрямую ${nd}, с пересадкой ${L.length-nd})`,
    ...[...by].flatMap(([iso,rs])=>['',`*${isoDM(iso)}*`,...rs.map(r=>`${r.direct?'✈':'🔁'} ${r.n} — ${r.fl||'?'}${r.t?' '+r.t:''}${r.direct?'':' через '+(CITY[r.dest]||r.dest||'?')}${r.h?' · '+r.h:''}${r.pu?' · сбор '+r.pu:''}${r.phone?' · '+r.phone:''}`)])].join('\n'),true)}
(function(){const sec=$('#v-dep');if(!sec)return;const box=document.createElement('details');box.className='panel df-box';box.id='dfBox';
  box.innerHTML=`<summary><b>🔎 Кто летит в город</b> <span class="hint">— даты + город: напрямую и с пересадкой</span></summary>
    <div class="df-f"><label>с <input type="date" id="dfA"></label><label>по <input type="date" id="dfB"></label><input type="search" id="dfQ" placeholder="Город: Астана, Алматы, Бишкек, NQZ…" autocomplete="off"></div><div id="dfRes"></div>`;
  sec.insertBefore(box,sec.firstChild);const t=isoToday();$('#dfA').value=t;$('#dfB').value=isoAdd(t,1);
  ['dfA','dfB'].forEach(id=>$('#'+id).onchange=dfRender);$('#dfQ').oninput=dfRender;box.ontoggle=()=>{if(box.open)dfRender()}})();
