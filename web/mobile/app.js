import {createCollectionMap} from '/collection-map.js';
import {createAmapMap, loadAmap} from '/amap-map.js';

const byId = id => document.getElementById(id);
const mapPanel = byId('map');
const gate = byId('gate');
const login = byId('login');
const loginError = byId('login-error');
const sourceStrip = byId('sources');
const sheet = byId('sheet');
const sheetTitle = byId('sheet-title');
const sheetContent = byId('sheet-content');
const status = mapPanel.querySelector('.map-status');
const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone;
const text = value=>String(value??'').replace(/[&<>"']/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
const platformName = {xiaohongshu:'小红书',douyin:'抖音'};
const authorName = author=>author.name||platformName[author.platform]+'作者';
const origins = point=>[...new Set(point.sources.flatMap(source=>source.originIds?.length?source.originIds:['personal']))];
let data, map, mount, trigger, city, selected, statusTimer, reconnectTimer, connecting=false;
let source='';
let points=[];

async function request(path,body) {
  const response=await fetch(path,{
    method:body===undefined?'GET':'POST',cache:'no-store',signal:AbortSignal.timeout(10000),
    ...(body!==undefined&&{headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}),
  });
  if (!response.ok) {
    const {error}=await response.json().catch(()=>({}));
    throw Object.assign(new Error(error||'暂时连不上拾店。'),{status:response.status});
  }
  return response.json();
}

function showStatus(message) {
  clearTimeout(statusTimer);
  status.textContent=message;
  statusTimer=setTimeout(()=>{status.textContent='';},4200);
}

function citiesFor(places) {
  const counts = new Map();
  for (const place of places) if (place.city) counts.set(place.city,(counts.get(place.city)||0)+1);
  return [...counts].sort((a,b)=>b[1]-a[1]||a[0].localeCompare(b[0],'zh'));
}

function sourcePlaces() {
  return data.places.filter(point=>!source||origins(point).includes(source));
}

function view() {
  const authors=new Map(data.authors.map(author=>[author.id,author]));
  return {
    points:points.map(point=>{
      const ids=source?[source]:origins(point);
      const matches=ids.map(id=>authors.get(id)).filter(Boolean);
      const author=matches[0];
      return {...point,origin:{
        personal:ids.includes('personal'),name:author?authorName(author):'',
        avatar:author?.avatar,more:matches.length-1,
      }};
    }),
    selected,scope:JSON.stringify([city,source]),
  };
}

function avatar(author) {
  return `<span class="avatar" aria-hidden="true">${text([...authorName(author)][0])}${author.avatar?
    `<img src="${text(author.avatar)}" alt="" referrerpolicy="no-referrer">`:''}</span>`;
}

function drawSources() {
  const focused=sourceStrip.contains(document.activeElement)?document.activeElement.dataset.source:null;
  const chip=(id,label,icon='')=>`<button type="button" class="source-chip" data-source="${text(id)}" aria-pressed="${source===id}">${icon}<span>${text(label)}</span></button>`;
  const offset=sourceStrip.scrollLeft;
  sourceStrip.innerHTML=chip('','All')+chip('personal','我的收藏','<span class="bookmark" aria-hidden="true"></span>')+
    data.authors.map(author=>chip(author.id,authorName(author),avatar(author))).join('');
  sourceStrip.scrollLeft=offset;
  if (focused!==null) [...sourceStrip.children].find(button=>button.dataset.source===focused)?.focus({preventScroll:true});
}

function drawMap() {
  if (source&&source!=='personal'&&!data.authors.some(author=>author.id===source)) source='';
  points=sourcePlaces().filter(point=>!city||point.city===city);
  byId('city-name').textContent=city||'全部城市';
  mapPanel.querySelector('.map-count').textContent=points.length+' 家店';
  const empty=byId('map-empty');
  empty.hidden=points.length!==0;
  empty.querySelector('h2').textContent=data.places.length?'这里还没有符合筛选的门店':'地图里还没有门店';
  empty.querySelector('p').textContent=data.places.length?'可以切换城市或来源。':'先在电脑上的拾店导入并分析收藏。';
  byId('empty-reset').hidden=!city||!sourcePlaces().length;
  drawSources();
  map?.update(view());
}

function openSheet(title,html,from=document.activeElement) {
  if (!sheet.open) trigger=from;
  sheetTitle.textContent=title;
  sheetContent.innerHTML=html;
  if (!sheet.open) sheet.showModal();
  sheetTitle.focus();
}

function openCities() {
  const items=[['',sourcePlaces().length],...citiesFor(sourcePlaces())];
  openSheet('选择城市',`<ul class="sheet-list">${items.map(([name,count])=>
    `<li><button type="button" data-city="${text(name)}" aria-pressed="${city===name}"><span>${text(name||'全部城市')}</span><small>${count} 家</small></button></li>`).join('')}</ul>`);
}

function openList() {
  openSheet(`找到 ${points.length} 家店`,points.length?`<ul class="sheet-list">${points.map(point=>
    `<li><button type="button" data-place="${text(point.id)}"><span>${text(point.name)}</span><small>${text(point.district||point.city)}</small></button></li>`).join('')}</ul>`:'<p>可以切换城市或来源，查看其它门店。</p>');
}

function safeUrl(value,origin,pathname) {
  if (!URL.canParse(value||'')) return '';
  const url=new URL(value);
  return origin.includes(url.origin)&&pathname.test(url.pathname)&&!url.username&&!url.password?url.href:'';
}

function openPlace(id) {
  const point=points.find(item=>item.id===id);
  if (!point) return;
  selected=id;
  const labels=origins(point).map(key=>key==='personal'?'我的收藏':data.authors.find(author=>author.id===key))
    .filter(Boolean).map(label=>typeof label==='string'?label:authorName(label));
  const url=safeUrl(point.url,['https://www.amap.com'],/^\/place\/[a-z\d]+$/i);
  const notes=[...new Map(point.sources.map(item=>[item.url,item])).values()];
  openSheet(point.name,`<p>${[point.city,point.district,point.address].filter(Boolean).map(text).join(' · ')}</p>
    <div class="detail-sources">${labels.map(label=>`<span>${text(label)}</span>`).join('')}</div>
    ${url?`<a class="primary" href="${text(url)}" target="_blank" rel="noopener noreferrer">在高德地图打开 ↗</a>`:''}
    <div class="source-links">${notes.map(note=>{
      const source=safeUrl(note.url,['https://www.xiaohongshu.com','https://www.douyin.com'],/^\/(?:explore|video|note)\/[a-z\d]+$/i);
      return source?`<a href="${text(source)}" target="_blank" rel="noopener noreferrer">${text(platformName[note.platform]||'来源')} · ${text(note.title||'查看原帖')} ↗</a>`:'';
    }).join('')}</div>`);
  map?.update(view());
}

function about() {
  openSheet('拾店地图',`${standalone?'':`<p>在 iPhone 的 Safari 点「分享」→「添加到主屏幕」，开启「作为网页 App 打开」后点「添加」。</p>`}
    <p>打开地图时会读取同一拾店账号的最新地点。</p>
    ${data.mobile?'<button class="secondary" type="button" data-logout>退出账号</button>':'<a class="secondary" href="/install-ios">查看 iPhone 安装二维码</a>'}`);
}

async function mountMap() {
  const options={onPlace:openPlace,basemap:data.map,showPlaceNames:true,padding:{top:145,bottom:90}};
  if (data.amapJsKey&&(window.isSecureContext||!data.map)) {
    try {
      const amap=await loadAmap(data.amapJsKey);
      if (!data) return;
      map=createAmapMap(mapPanel,{...options,amap,initial:view()});
      await map.ready;
      return;
    } catch {
      map?.destroy();
      map=null;
      mapPanel.querySelector('.map-surface').replaceChildren();
    }
  }
  if (!data) return;
  if (!options.basemap) mapPanel.querySelector('.map-attribution').textContent='收藏点位';
  map=createCollectionMap(mapPanel,options);
  map.update(view());
}

function showGate(message,mode) {
  if (sheet.open) sheet.close();
  data=undefined;
  map?.destroy();
  map=null;
  mapPanel.hidden=true;
  gate.hidden=false;
  login.hidden=mode!=='login';
  byId('retry-connection').hidden=mode!=='retry';
  byId('gate-status').textContent=message;
}

async function refresh() {
  if (connecting) return;
  connecting=true;
  clearTimeout(reconnectTimer);
  try {
    const result=await request('/api/mobile/map');
    result.places=result.places.filter(point=>Number.isFinite(point.lng)&&Number.isFinite(point.lat));
    if (!data) city=citiesFor(result.places)[0]?.[0]||'';
    if (JSON.stringify(data)!==JSON.stringify(result)) {
      data=result;
      gate.hidden=true;
      mapPanel.hidden=false;
      drawMap();
      if (!map&&!mount) mount=mountMap().catch(()=>showStatus('地图暂不可用，仍可查看门店列表。')).finally(()=>{mount=null;});
    }
  } catch (error) {
    if (error.status===401) showGate('用网页版的拾店账号登录，查看你的收藏地图。','login');
    else {
      if (data) showStatus('正在重新连接，已显示上次加载的门店。');
      else showGate('正在重新连接拾店。请确认 iPhone 和 Mac 连着同一个 Wi‑Fi。','retry');
      reconnectTimer=setTimeout(()=>{if (!document.hidden) refresh();},4000);
    }
  } finally { connecting=false; }
}

login.addEventListener('submit',async event=>{
  event.preventDefault();
  const submit=login.querySelector('button');
  const values=Object.fromEntries(new FormData(login));
  loginError.hidden=true;
  submit.disabled=true;
  submit.textContent='正在登录…';
  try {
    await request('/api/login',values);
    login.reset();
    source='';
    selected=null;
    await refresh();
  } catch (error) {
    loginError.textContent=error.message;
    loginError.hidden=false;
  } finally {
    submit.disabled=false;
    submit.textContent='登录并打开地图';
  }
});

sourceStrip.addEventListener('click',event=>{
  const button=event.target.closest('[data-source]');
  if (!button||source===button.dataset.source) return;
  source=button.dataset.source;
  const matches=sourcePlaces();
  if (city&&matches.length&&!matches.some(point=>point.city===city)) city='';
  selected=null;
  drawMap();
});

document.addEventListener('click',async event=>{
  const control=event.target.closest('button');
  if (!control) return;
  if (control.hasAttribute('data-close')) sheet.close();
  else if (control.id==='retry-connection') refresh();
  else if (control.id==='empty-reset') {city='';drawMap();}
  else if (control.dataset.sheet==='cities') openCities();
  else if (control.dataset.sheet==='list') openList();
  else if (control.dataset.sheet==='about') about();
  else if (control.hasAttribute('data-city')) {
    city=control.dataset.city;
    selected=null;
    sheet.close();
    drawMap();
  } else if (control.dataset.place) openPlace(control.dataset.place);
  else if (control.hasAttribute('data-logout')) {
    control.disabled=true;
    try { await request('/api/mobile/logout',{}); await refresh(); }
    catch (error) { control.disabled=false;showStatus(error.message); }
  }
});
document.addEventListener('error',event=>{
  if (event.target.matches?.('.avatar img')) event.target.remove();
},true);
sheet.addEventListener('close',()=>{
  if (selected) {selected=null; if (data) map?.update(view());}
  if (trigger?.isConnected) trigger.focus({preventScroll:true});
  else if (data) mapPanel.querySelector('.map-surface').focus({preventScroll:true});
});
document.addEventListener('visibilitychange',()=>{if (!document.hidden) refresh();});
window.addEventListener('pageshow',event=>{if (event.persisted) refresh();});
setInterval(()=>{if (data&&!document.hidden) refresh();},30000);
refresh();
