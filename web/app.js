const root = document.querySelector('#app');
const notice = document.querySelector('#notice');
const deleteImportDialog=document.querySelector('#delete-import-dialog');
const deleteImportError=document.querySelector('#delete-import-error');
const model = { session:null, data:null, demo:null, mode:'live', page:'import', city:'', source:'', query:'',
  auth:'register', installed:false, connected:false, connecting:false, installOpen:false, selected:null,
  selectedReview:null,retryingPoi:new Set(),retryingAllPoi:false };
const platforms = {
  douyin:{ name:'抖音', className:'douyin', mark:'♪', url:'https://www.douyin.com/user/self?showTab=favorite_collection',
    route:'登录后打开「我的 → 收藏 → 视频」', authorUrl:'https://www.douyin.com/', authorRoute:'打开作者主页的「作品」' },
  xiaohongshu:{ name:'小红书', className:'xhs', mark:'小红书', url:'https://www.xiaohongshu.com/explore',
    route:'登录后打开「我 → 收藏 → 笔记」', authorUrl:'https://www.xiaohongshu.com/explore', authorRoute:'打开作者主页的「笔记」' },
};
const defaultData = { material:{pending:0,ready:0,partial:0,unavailable:0,speechReady:0,backfilled:0}, places:[], review:[], unmatched:[], activity:[], batches:[], counts:{total:0,done:0,queued:0,failed:0,filtered:0} };
const stages = { media:'正在解析素材', extract:'正在识别餐厅', match:'正在匹配门店', done:'已完成' };
const formatter = new Intl.DateTimeFormat('zh-CN',{dateStyle:'short',timeStyle:'short'});
const budgetTime = new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',month:'long',day:'numeric',hour:'2-digit',minute:'2-digit',hourCycle:'h23'});
const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g,ch => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch]));
const e = escapeHtml;
const external = 'target="_blank" rel="noopener noreferrer"';
const brand = '<span class="brand-pin" aria-hidden="true"></span><span class="brand-name">拾店</span>';
const label = value => platforms[value]?.name || value;
const bridgeWaiting = new Map();
let toastTimeout, polling, reconnectTimer, loadMap, collectionMap, focusPlace=false;
const receivedInvite=/^#invite=([A-Za-z0-9_-]{43})$/.exec(location.hash)?.[1];
let trialInvite=receivedInvite;
try {
  if (receivedInvite) sessionStorage.setItem('shidian-invite',receivedInvite);
  else trialInvite=sessionStorage.getItem('shidian-invite');
} catch { /* The invite in the current tab still works. */ }
if (receivedInvite) history.replaceState(null,'',location.pathname+location.search+'#import');

async function api(path, values, method = values === undefined ? 'GET' : 'POST') {
  const response = await fetch(path,{method, ...(method==='GET'&&{signal:AbortSignal.timeout(8000)}), ...(values !== undefined && {
    headers:{'Content-Type':'application/json'},body:JSON.stringify(values),
  })});
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || '操作暂未完成。');
  return result;
}
function toast(message) {
  notice.textContent = message;
  notice.classList.add('visible');
  clearTimeout(toastTimeout);
  toastTimeout = setTimeout(() => notice.classList.remove('visible'), 4000);
}
function link(page, name, icon) {
  const selected = model.page === page || (page === 'map' && model.page === 'place');
  return `<a href="#${page}" class="nav-link${selected ? ' current' : ''}" ${selected ? 'aria-current="page"' : ''}><span aria-hidden="true">${icon}</span>${name}</a>`;
}
function safePlaceLink(place) {
  return /^https:\/\/www\.amap\.com\/place\/[A-Za-z0-9]+$/.test(place?.url || '') ? place.url : 'https://www.amap.com/';
}
function safeSourceLink(url) {
  if (!URL.canParse(url || '')) return '';
  const parsed = new URL(url);
  if (!/^https:\/\/www\.(?:douyin|xiaohongshu)\.com\/(?:video|note|explore)\/[a-z0-9]+$/i.test(parsed.origin + parsed.pathname) ||
      parsed.username || parsed.password) return '';
  if ([...parsed.searchParams.keys()].some(key => !['xsec_token','xsec_source'].includes(key))) return '';
  return parsed.href;
}
function view() { return (model.mode === 'demo' ? model.demo : model.data) || defaultData; }
const sourceIds = source => source.originIds?.length ? source.originIds : ['personal'];
const authorName = author => author?.name || (author ? label(author.platform)+'作者' : '作者');
function authorAvatar(author) {
  return `<span class="author-avatar" aria-hidden="true">${e([...authorName(author)][0])}${author.avatar
    ? `<img src="${e(author.avatar)}" alt="" referrerpolicy="no-referrer">` : ''}</span>`;
}
function sourcePoints(data=view()) {
  return data.places.filter(point=>!model.source||point.sources?.some(source=>sourceIds(source).includes(model.source)));
}
function filteredPoints(data=view()) {
  const query=model.query.trim().toLowerCase();
  return sourcePoints(data).filter(point=>(!model.city||point.city===model.city)&&(!query||matchesPlace(point,query)));
}
function batchName(batch,author) {
  return author?authorName(author)+' · '+label(batch.platform):label(batch.platform)+(batch.source==='liked'?'点赞':'收藏');
}
function adjustable(data) { return [...data.review,...(data.branchChoices||[])]; }
function matchesPlace(point,query) {
  return [point.name,point.city,point.district,point.address,...(point.sources||[]).map(source=>source.mention)]
    .join(' ').toLowerCase().includes(query);
}
function currentPlace() { return view().places.find(point => point.id === model.selected); }

function demoDefaults(demo) {
  for (const item of demo.review) {
    item.selected=item.options[0];
    if (!item.selected) continue;
    let point=demo.places.find(point=>point.id===item.selected.id);
    if (!point) { point={...item.selected,sources:[]};demo.places.push(point); }
    point.sources.push({...item.source,branchChoice:item.id});
  }
  demo.unmatched=demo.review.filter(item=>!item.selected);
  demo.review=demo.review.filter(item=>item.selected);
  return demo;
}

function drawAuth() {
  const register = model.auth === 'register';
  const needInvite=model.session?.inviteRequired&&!trialInvite;
  return `<header class="auth-header"><a class="brand" href="/" aria-label="拾店首页">${brand}</a>
    ${needInvite?'':`<button type="button" class="button ghost" data-action="auth-mode" data-mode="${register ? 'login' : 'register'}">${register ? '已有账号？登录' : '没有账号？注册'}</button>`}
  </header><main class="auth-layout">
    <section class="auth-content">
      <div class="auth-copy"><div class="kicker"><span></span>你的收藏地图</div>
      <h1>收藏的好店，<br>下次找得到<span class="heading-dot">。</span></h1>
      <p>把抖音和小红书里的美食收藏，整理成一张能找店的地图。</p></div>
      <form id="auth-form" class="auth-card">
        <h2>${register ? '创建账号' : '登录拾店'}</h2>
        ${needInvite?'<p>首次使用请从收到的试用链接注册。</p>':''}
        <label for="username">账号</label>
        <input id="username" name="username" autocomplete="username" required maxlength="32" minlength="2" placeholder="输入账号">
        <label for="password">密码</label>
        <input id="password" name="password" type="password" autocomplete="${register ? 'new-password' : 'current-password'}" required minlength="8" maxlength="128" placeholder="至少 8 位">
        <p class="error-text" id="auth-error" hidden role="alert"></p>
        <button class="button primary" type="submit">${register ? '注册并开始' : '登录' }<span aria-hidden="true">→</span></button>
      </form>
    </section>
    <figure class="auth-illustration">
      <canvas id="intro-art" width="850" height="620" aria-hidden="true"></canvas>
      <div class="folio-top"><span class="stamp-pin" aria-hidden="true">✳</span><div><strong>收藏地图预览</strong><small>示例门店</small></div></div>
      <div class="folio-place p-one"><i></i><span>天池拉面<small>上海 · 杨浦</small></span></div>
      <div class="folio-place p-two"><i></i><span>包家兄弟<small>成都 · 青羊</small></span></div>
      <figcaption><span>上海 · 成都</span><span>示意图</span></figcaption>
    </figure>
  </main>`;
}

function header() {
  return `<header class="app-header"><div class="header-content">
    <a class="brand" href="#import" aria-label="拾店首页">${brand}</a>
    <nav aria-label="主导航">${link('map','收藏地图','⌖')}${link('import','导入收藏','↧')}${link('activity','处理进度','◷')}</nav>
    <div class="account"><span class="avatar" aria-hidden="true">${e(model.session.username.slice(0,1).toUpperCase())}</span><span class="account-name">${e(model.session.username)}</span><button class="text-button" data-action="logout" type="button">退出</button></div>
  </div></header>`;
}

function platformCard(key, author = false) {
  const platform = platforms[key];
  const batch = model.data?.batches.find(value => value.platform === key && (value.source==='author')===author);
  return `<article class="platform-card">
    <div class="platform-top"><span class="platform-logo ${platform.className}" aria-hidden="true">${platform.mark}</span>
      <div><h3>${platform.name}</h3><p>${author?platform.authorRoute:platform.route}</p></div></div>
    <div class="platform-meta">${batch ? `<span class="dot good"></span>已同步 ${batch.count} 条` : '<span class="dot"></span>等待同步'}</div>
    <a href="${author?platform.authorUrl:platform.url}" ${external} class="button ${model.connected ? 'primary' : 'outline'}">打开${platform.name}<span aria-hidden="true">↗</span></a>
  </article>`;
}

function drawImport() {
  const hasData = model.data?.counts.total > 0;
  const sourceMode = model.data?.sourceMode;
  const trial = !model.session.ready && !model.data?.paused;
  const nextStep=sourceMode==='okdata'?'同步完成后，回到处理进度页点击「开始分析」。':
    sourceMode==='server'?'同步后，后台会读取原帖。':'首次授权后，插件会在后台读取原帖。素材读取期间请保持浏览器打开。';
  return `<main class="shell import-shell">
    <div class="page-head intro-head"><div><div class="kicker"><span></span>导入地点</div><h1>同步收藏和作者地点<span class="heading-dot">。</span></h1>
      <p>打开个人收藏页或作者主页，再点一下「拾店」。</p></div><div class="intro-side"><span aria-hidden="true" class="compass">✳</span>
      ${hasData ? '<a href="#map" class="button outline">查看我的地点 <span aria-hidden="true">→</span></a>' : ''}
      ${model.session.demo ? `<button type="button" class="${hasData?'text-button':'button outline'}" data-action="demo">看试跑样例<span aria-hidden="true">→</span></button>` : ''}</div></div>
    <section class="install-block">
      <div class="step-number">01</div>
      <div class="install-content"><h2>${model.installed && !model.connected ? '连接拾店插件' : '安装拾店插件'}</h2>
      <p>${model.connected ? '插件已连接到当前账号，两端都可以开始同步。' : '在 Chrome 或 Edge 安装后，回到本页连接插件。'}</p>
      <div class="install-actions">${model.connected ? '<span class="connection pill"><span class="dot good"></span>已连接</span><button type="button" class="text-button" data-action="extension-options">采集设置</button>' :
        `${model.installed ? '' : `<a class="button primary" href="${e(model.session.extensionStore || '/extension.zip')}" ${model.session.extensionStore ? external : 'download data-action="install-help"'}>${model.session.extensionStore ? '在商店安装' : '下载插件'}<span aria-hidden="true">↧</span></a>`}
        <button type="button" class="button ${model.installed ? 'primary' : 'outline'}" data-action="connect" ${model.connecting ? 'disabled' : ''}>${model.connecting ? '正在连接…' : '已安装，连接插件'}</button>`}
        ${!model.connected && !model.installed && !model.session.extensionStore ? '<button type="button" class="text-button" data-action="install-help">安装方法</button>' : ''}</div>
      ${model.installOpen && !model.connected ? `<div class="install-guide">
        <ol><li>解压下载的 ZIP。</li><li>在浏览器地址栏打开 <code>chrome://extensions/</code>，开启「开发者模式」。</li>
        <li>点「加载已解压的扩展程序」，选择 <code>shidian-extension</code> 文件夹。可以在工具栏的拼图菜单里固定「拾店」。</li>
        <li>回到拾店。点「已安装，连接插件」。</li></ol>
        <button type="button" class="text-button" data-action="copy-extension">复制扩展管理地址</button>
      </div>` : ''}</div>
      <span class="install-decoration" aria-hidden="true">⌘</span>
    </section>
    <section class="collection-block"><div class="section-heading"><div class="step-number">02</div><div><h2>在收藏页点一下「拾店」</h2><p>抖音和小红书分别同步。${nextStep}</p></div></div>
    <div class="platforms">${Object.keys(platforms).map(key=>platformCard(key)).join('')}</div></section>
    <section class="collection-block" aria-labelledby="author-guide-heading">
      <div class="section-heading"><div class="step-number">03</div><div>
        <h2 id="author-guide-heading" tabindex="-1">在作者主页点一下「拾店」</h2><p>${nextStep}</p>
      </div></div>
      <div class="platforms">${Object.keys(platforms).map(key=>platformCard(key,true)).join('')}</div>
      <form class="author-link-form" id="author-link-form">
        <label class="visually-hidden" for="author-link">作者主页链接</label>
        <input id="author-link" name="url" type="url" placeholder="粘贴作者主页链接" value="${e(model.authorLink)}" required>
        <button type="submit" class="button outline">打开作者主页 ↗</button>
      </form>
    </section>
    ${trial ? '<p class="quiet-callout"><span class="dot amber"></span>当前可以同步收藏。后台分析服务尚未开启。</p>' : ''}
  </main>`;
}

function drawMapPanel() {
  return `<div id="collection-map" class="map-panel">
    <div class="map-surface" role="region" aria-label="收藏门店地图"></div>
    <div class="map-controls" role="group" aria-label="地图操作">
      <button type="button" data-map="in" aria-label="放大地图" title="放大地图">+</button>
      <button type="button" data-map="out" aria-label="缩小地图" title="缩小地图">−</button>
      <button type="button" data-map="locate" aria-label="我的位置" title="我的位置">⌖</button>
      <button type="button" data-map="fit" aria-label="查看全部门店" title="查看全部门店">↗</button>
    </div>
    <span class="map-caption map-attribution">${model.session.map||model.session.amapJsKey?'正在加载高德底图…':'收藏点位预览'}</span>
    <span class="map-count"></span>
    <span class="map-status" role="status"></span>
  </div>`;
}
function placeCard(point) {
  return `<li class="place-card"><button type="button" class="place-open" data-action="place" data-id="${e(point.id)}">
    <span class="mini-pin" aria-hidden="true"></span><span class="place-copy"><strong>${e(point.name)}</strong>
    <span>${e(point.district)}${point.address ? ' · ' + e(point.address) : ''}</span></span>
    <span class="chevron" aria-hidden="true">›</span></button></li>`;
}
function provenance(source) {
  const timestamps = source.receipts.map(r => r.meta?.fetched_at || r.meta?.provider_finished_at || r.meta?.received_at).filter(Boolean);
  const first = timestamps.length ? new Date(timestamps[0]) : null;
  const spent = source.receipts.reduce((sum,r) => sum + Number(r.chargedUsd || 0),0);
  const billing = source.receipts.some(r => r.chargedUsd === null) ? '有回执待核对' : 'USD ' + spent.toFixed(3);
  return `<details class="provenance"><summary>素材来源</summary><p>${e(label(source.platform))} · Okdata${source.replayed ? ' · 复用试跑素材' : ''}
      ${first && Number.isFinite(first.valueOf()) ? '<br>' + e(formatter.format(first)) : ''}<br>原取数费用 ${e(billing)}</p></details>`;
}
function drawPlaceDetail(point) {
  const sourceList = point.sources || [];
  const authorById = new Map((view().authors||[]).map(author=>[author.id,author]));
  const addr = [point.city,point.district,point.address].filter(Boolean).join(' · ');
  return `<div class="place-detail">
    <button type="button" class="text-button back" data-action="back-map">← 返回地点列表</button>
    <p class="eyebrow"><span class="mini-pin" aria-hidden="true"></span>${e(point.category || '餐饮门店')}</p>
    <h2 tabindex="-1">${e(point.name)}</h2><p class="detail-address">${e(addr)}</p>
    <a href="${e(safePlaceLink(point))}" ${external} class="button primary">在高德地图打开<span aria-hidden="true">↗</span></a>
    <div class="detail-sources"><h3>原帖来源</h3>${sourceList.map(source => `<article>
      <span class="source-label">${e(label(source.platform))}</span>
      ${sourceIds(source).map(id=>id==='personal'?'<span class="source-label">个人收藏</span>':
        authorById.has(id)?`<a class="source-label" href="${e(authorById.get(id).url)}" ${external}>${e(authorName(authorById.get(id)))}</a>`:'').join(' ')}
      <strong>${e(source.title || source.mention || '原帖')}</strong>
      ${source.branchChoice ? `<p>${source.tentative===false?'':'暂定地点 · '}<a href="#review/${e(source.branchChoice)}">调整默认分店</a></p>` : ''}
      ${source.evidence ? `<p>${e(source.evidence)}</p>` : ''}${source.analysisMedia ? `<p>识别素材 · ${e(source.analysisMedia)}</p>` : ''}${source.browserSource ? `<p>浏览器原帖素材 · ${e(formatter.format(new Date(source.browserSource.capturedAt)))}</p>` : ''}${source.receipts?.length ? provenance(source) : ''}${safeSourceLink(source.url) ? `<a href="${e(source.url)}" ${external}>查看原帖 ↗</a>` : ''}
    </article>`).join('')}</div>
  </div>`;
}
function drawMap() {
  const data = view();
  const all = sourcePoints(data);
  const cities = [...new Set(all.map(item => item.city).filter(Boolean))];
  const points = model.city ? all.filter(item => item.city === model.city) : all;
  const detail = currentPlace();
  const list = filteredPoints(data);
  const sourceChip=(id,text,author)=>`<button type="button" data-action="source" data-source="${e(id)}"
    class="chip${model.source===id?' selected':''}" aria-pressed="${model.source===id}"
    ${author?`title="${e(authorName(author)+' · '+label(author.platform))}"`:''}>${author?authorAvatar(author):''}${e(text)}</button>`;
  return `<main class="shell map-shell">
    <div class="page-head"><div><div class="kicker"><span></span>${model.mode === 'demo' ? '试跑样例' : '我的地点'}</div><h1>收藏地图<span class="heading-dot">。</span></h1><p>${model.mode === 'demo' ? '用合成门店和笔记预览导入、地图筛选与分店匹配。' : '查看从个人收藏和作者作品里找到的门店。'}</p></div>
      <div class="page-actions">${model.mode === 'demo' ? '<button type="button" class="button outline" data-action="leave-demo">返回我的收藏</button><button type="button" class="button primary" data-action="import-demo">导入这 3 条样例</button>' : `${model.session.mobileInstall?'<a class="button outline" href="/install-ios">安装到 iPhone</a>':''}<a class="button outline" href="#import">导入收藏</a><a class="button primary" href="#authors">添加作者地点 <span aria-hidden="true">＋</span></a>`}</div></div>
    <div class="map-toolbar"><div class="chips source-chips" role="group" aria-label="按来源筛选">
      ${sourceChip('','全部来源')}${sourceChip('personal','个人收藏')}
      ${(data.authors||[]).map(author=>sourceChip(author.id,authorName(author),author)).join('')}</div>
      <div class="chips" role="group" aria-label="按城市筛选"><button type="button" data-action="city" data-city="" class="chip${!model.city ? ' selected' : ''}" aria-pressed="${!model.city}">全部城市</button>
      ${cities.map(city => `<button type="button" data-action="city" data-city="${e(city)}" class="chip${model.city === city ? ' selected' : ''}" aria-pressed="${model.city === city}">${e(city)}</button>`).join('')}</div>
      <div class="map-review-links">${adjustable(data).length ? '<a class="review-chip" href="#review">调整默认分店 <span aria-hidden="true">→</span></a>' : ''}
      ${data.unmatched?.length ? `<a class="chip" href="#unmatched">未找到门店 ${data.unmatched.length} <span aria-hidden="true">→</span></a>` : ''}</div></div>
    <div class="map-layout">${drawMapPanel()}<aside class="map-rail" aria-label="门店信息">${detail ? drawPlaceDetail(detail) :
      `<div class="rail-head"><h2>门店 <small id="rail-count">${list.length}</small></h2>
      ${points.length ? `<label class="visually-hidden" for="place-search">搜索店名或地址</label><input id="place-search" type="search" placeholder="搜索店名或地址" value="${e(model.query)}">` : ''}</div>
      <ul class="place-list" id="place-list">${list.map(placeCard).join('') || `<li class="rail-empty">${model.source&&model.source!=='personal'&&!points.length&&!model.city?'暂时没有找到这位作者的门店。<a href="#activity">查看处理进度 →</a>':'这里还没有符合条件的门店。'}</li>`}</ul>`}</aside></div>
  </main>`;
}

function drawActivity() {
  const data = model.data || defaultData;
  const ready = model.session.ready;
  const paused=Boolean(data.paused);
  const resumeAt=!paused&&data.nextBudgetAt?budgetTime.format(data.nextBudgetAt):'';
  const okdata=data.sourceMode==='okdata';
  const waitingForOkdata=okdata&&!data.okdataReady&&data.batches.some(batch=>batch.materialMissing||batch.materialPending);
  const material = data.material || defaultData.material;
  const missing = okdata ? 0 : material.partial + material.unavailable;
  const metrics=[[data.counts.total,'已同步索引'],[data.counts.queued,'待处理'],[data.counts.done,'已分析'],
    okdata?[data.counts.filtered,'轻筛排除']:[data.counts.failed,'待重试']];
  return `<main class="shell activity-shell">
    <div class="page-head"><div><div class="kicker"><span></span>后台任务</div><h1>处理进度<span class="heading-dot">。</span></h1>${okdata?'<p>点击「开始分析」后，后台会按标题轻筛，再用 Okdata 取材。每条内容的素材就绪后就会进入分析。</p>':!paused?'<p>原帖素材归档后，后台会自动分析。</p>':''}</div><a href="#import" class="button outline">导入收藏 →</a></div>
    ${paused ? '<section class="analysis-hold" aria-label="处理状态"><span class="dot amber" aria-hidden="true"></span><div><strong>取材和分析已暂停</strong><p>收藏仍可同步。已同步的索引会保留，恢复后可继续处理。</p></div></section>' :
      !ready && data.counts.queued ? `<section class="analysis-hold" aria-label="分析服务状态">
      <span class="dot amber" aria-hidden="true"></span><div><strong>分析服务尚未开启</strong>
      <p>${okdata?'收藏可以同步，取材和门店识别进度会在这里显示。':'已经取齐素材的收藏，接通千问后会自动分析。'}</p></div>
    </section>` : waitingForOkdata ? `<section class="analysis-hold" aria-label="原帖取材状态">
      <span class="dot amber" aria-hidden="true"></span><div><strong>Okdata 取材额度未开启</strong>
      <p>可以开始轻筛和分析已有素材。需要取材的收藏会等待额度。</p></div>
    </section>` : ''}
    <div class="metrics">${metrics.map(([number,title])=>`<div><strong>${number}</strong><span>${title}</span></div>`).join('')}</div>
    ${material.pending+material.ready+(material.partialReady||0)+missing ? `<section class="material-status" aria-label="原帖素材进度">
      <strong>原帖素材</strong><span>已归档 ${material.ready} 条</span>
      ${material.partialReady ? `<span>已有部分素材可分析 ${material.partialReady} 条</span>` : ''}
      ${material.pending&&!okdata ? `<span>${paused?'等待取材':'读取或归档中'} ${material.pending} 条</span>` : ''}
      ${material.backfilled ? `<span>Okdata 已归档 ${material.backfilled} 条</span>` : ''}
      ${material.speechReady ? `<span>已取得口播 ${material.speechReady} 条</span>` : ''}
      ${missing ? `<span>取材未完成 ${missing} 条</span>` : ''}
    </section>` : ''}
    <section class="activity-board"><div class="board-heading"><h2 id="imports-heading" tabindex="-1">导入记录</h2>${!paused&&data.counts.failed ? '<button type="button" class="button outline" data-action="retry">重试失败内容</button>' : ''}</div>
      ${data.batches.length ? data.batches.map(batch => {
        const author=(data.authors||[]).find(item=>item.id===batch.authorId);
        const screened=!okdata||batch.screeningState==='ready';
        const canStart=okdata&&batch.queued&&['waiting','error'].includes(batch.screeningState);
        const canCapture=!paused&&screened&&batch.materialMissing&&(!okdata||data.okdataReady);
        const budgetWaiting=batch.materialBudgetWaiting||0;
        const providerWaiting=batch.materialProviderWaiting||0;
        const settlementWaiting=batch.materialSettlementWaiting||0;
        const materialPending=batch.materialPending-budgetWaiting-providerWaiting-settlementWaiting;
        return `<article class="batch-row">${author?authorAvatar(author):`<span class="platform-logo ${platforms[batch.platform]?.className || ''}" aria-hidden="true">${platforms[batch.platform]?.mark || ''}</span>`}
      <div class="batch-meta"><strong>${e(batchName(batch,author))}</strong><span class="source-label">${author?'作者导入':'个人收藏'}</span>
      <small>${e(formatter.format(batch.received))}${batch.verified.reason==='item_limit'?' · 已达到单次采集上限':batch.verified.status==='unverified_or_partial'?' · 按网页实际读取条数同步':batch.verified.status==='pilot_replay'?' · 试跑样例':''}</small></div>
      <div class="batch-count">
        <progress max="${Math.max(1,batch.count)}" value="${batch.done+batch.failed+batch.filtered}" aria-label="已处理条数"></progress>
        <small>${batch.done} / ${batch.count} 条已分析${batch.filtered ? ' · '+batch.filtered+' 条轻筛排除' : ''}${batch.failed ? ' · '+batch.failed+' 待重试' : ''}</small>
        ${okdata&&batch.screeningState==='screening' ? `<small>正在轻筛${batch.screeningPending?' · 剩余 '+batch.screeningPending+' 条':''}</small>` : ''}
        ${okdata&&batch.screeningState==='error' ? '<small>轻筛暂未完成，重试后再取材</small>' : ''}
        ${screened&&batch.materialMissing ? `<small>${batch.materialMissing} 条取材未完成${batch.materialFetchFailed?` · ${batch.materialFetchFailed} 条平台侧失败`:''}</small>` : ''}
        ${screened&&materialPending ? `<small>${materialPending} 条${paused?'等待取材':okdata&&!data.okdataReady?'等待 Okdata 额度或配置':'等待或正在取材'}</small>` : ''}
        ${screened&&budgetWaiting ? `<small>${budgetWaiting} 条等待下一轮 Okdata 日额度</small>${resumeAt?`<small>北京时间 ${e(resumeAt)} 后自动继续取材</small>`:''}` : ''}
        ${screened&&providerWaiting ? `<small>${providerWaiting} 条等待 Okdata 服务重试</small>` : ''}
        ${screened&&settlementWaiting ? `<small>${settlementWaiting} 条等待核对 Okdata 扣费</small>` : ''}
        ${screened&&batch.analysisPending ? `<small>${batch.analysisPending} 条素材就绪，${paused?'等待分析':ready?'待分析或分析中':'等待分析服务'}</small>` : ''}
      </div>
      <div class="batch-actions">
        ${canStart ? `<button type="button" class="text-button" data-action="capture-import" data-id="${e(batch.id)}" ${paused||!data.screeningReady?'disabled':''}>${batch.screeningState==='error'?'重试轻筛':'开始分析'}</button>` : ''}
        ${canCapture ? `<button type="button" class="text-button" data-action="capture-import" data-id="${e(batch.id)}" aria-label="重试这 ${batch.materialMissing} 条未完成的取材">重试取材</button>` : ''}
        <button type="button" class="text-button batch-delete" data-action="delete-import" data-id="${e(batch.id)}" aria-label="删除 ${e(batchName(batch,author)+' '+formatter.format(batch.received))} 的导入任务">删除</button>
      </div>
      </article>`;
      }).join('') : '<div class="activity-empty"><h3>还没有导入记录</h3><p>在抖音或小红书的收藏页、作者主页点击插件后，这里会显示同步结果。</p><a class="text-link" href="#import">前往导入 →</a></div>'}
    </section>
    ${!paused&&data.activity.length ? `<section class="activity-board"><div class="board-heading"><h2>正在处理的内容</h2></div>
    ${data.activity.map(item => `<article class="work-row"><div><strong>${e(item.title || label(item.platform) + '收藏')}</strong><small>${e(item.error || stages[item.stage] || '已排队')}</small></div><span class="pill">${item.state==='failed' ? '待重试' : '处理中'}</span></article>`).join('')}</section>` : ''}
    ${adjustable(data).length||data.unmatched?.length ? `<div class="activity-next map-review-links">
      ${adjustable(data).length ? '<a class="button outline" href="#review">调整默认分店 →</a>' : ''}
      ${data.unmatched?.length ? `<a class="button outline" href="#unmatched">未找到门店 ${data.unmatched.length} →</a>` : ''}</div>` : ''}
  </main>`;
}

function drawReview() {
  const all=adjustable(view());
  const items=model.selectedReview?all.filter(item=>item.id===model.selectedReview):all;
  return `<main class="shell review-shell"><div class="page-head"><div><h1>调整默认分店<span class="heading-dot">。</span></h1><p>地图已显示最可能的一家，你可以在这里换分店。</p></div><a class="button outline" href="#map">回到收藏地图 →</a></div>
  ${items.length ? items.map(item=>`<article class="review-card"><div class="review-heading"><div><span class="source-label">${e(label(item.source?.platform || '原收藏'))}</span><h2>${e(item.name)}</h2>
  ${item.source?.evidence ? `<p>${e(item.source.evidence)}</p>` : ''}</div>${safeSourceLink(item.source?.url) ? `<a class="text-link" href="${e(item.source.url)}" ${external}>查看原收藏 ↗</a>` : ''}</div>
  <ul class="review-options">${item.options.map(option=>`<li><div><a href="${e(safePlaceLink(option))}" ${external}>${e(option.name)} ↗</a>${option.id===item.selected?.id ? ' <span class="source-label">地图当前显示</span>' : ''}<p>${e([option.city,option.district,option.address].filter(Boolean).join(' · '))}</p></div>
  ${option.id!==item.selected?.id?`<button class="button outline" type="button" data-action="confirm" data-review="${e(item.id)}" data-option="${e(option.id)}">设为默认</button>`:''}</li>`).join('')}</ul>
  </article>`).join('') : '<div class="activity-board activity-empty"><h3>暂无可调整的默认分店</h3><a href="#map" class="text-link">返回收藏地图 →</a></div>'}
  </main>`;
}

function drawUnmatched() {
  const data=view();
  const items=data.unmatched||[];
  const canRetry=model.mode==='live'&&data.poiAgentReady;
  const bulkActive=model.retryingAllPoi||items.some(item=>item.agentBulk);
  const queued=items.filter(item=>item.agentPending||item.agentRunning).length;
  return `<main class="shell review-shell"><div class="page-head"><div><h1>未找到门店<span class="heading-dot">。</span></h1><p>规则搜索找不到候选时，千问会尝试用简称或别名补查。已有记录可以一键重新排队。</p></div><div class="page-actions">
    ${canRetry&&items.length?`<button type="button" class="button primary" data-action="retry-all-poi" ${bulkActive||queued===items.length?'disabled':''}>${bulkActive?'正在批量补查…':'全部补查'}</button>`:''}
    <a class="button outline" href="#map">回到收藏地图 →</a></div></div>
    ${queued?`<p class="quiet-callout" role="status">${queued} 条等待或正在补查，离开页面后会继续。</p>`:''}
    ${items.length?items.map(item=>`<article class="review-card"><div class="review-heading"><div>
      <span class="source-label">${e(label(item.source.platform))}</span><h2>${e(item.name)}</h2>
      <p>${e([item.signals.city,item.signals.district,item.signals.branch,item.signals.address].filter(Boolean).join(' · '))}</p>
      ${item.agentPending&&!item.agentRunning?`<p>${item.agentRetrying?'搜索服务暂忙，等待自动重试':'等待千问补查'}</p>`:''}
      ${item.source.evidence?`<p>${e(item.source.evidence)}</p>`:''}
      ${item.options.filter(point=>point.addressCandidate).map(point=>
        `<p>原址候选 · ${e(point.name)} · ${e(point.address)}。待核实是否为同一家店。</p>
        <a class="text-link" href="${e(safePlaceLink(point))}" ${external}>在高德查看候选 ↗</a>`).join('')}
      ${item.options.filter(point=>point.landmark).map(point=>
        `<p>原帖商场 · ${e(point.name)} · ${e(point.address)}。门店位置待核实。</p>
        <a class="text-link" href="${e(safePlaceLink(point))}" ${external}>在高德查看商场 ↗</a>`).join('')}
      ${safeSourceLink(item.source.url)?`<a class="text-link" href="${e(item.source.url)}" ${external}>查看原收藏 ↗</a>`:''}
    </div>${canRetry?`<button type="button" class="button outline" data-action="retry-poi" data-id="${e(item.id)}" ${model.retryingPoi.has(item.id)||item.agentRunning||item.agentPending?'disabled':''}>${model.retryingPoi.has(item.id)||item.agentRunning?'补查中…':item.agentPending?'已排队':'用千问补查'}</button>`:''}</div></article>`).join(''):
    '<div class="activity-board activity-empty"><h3>暂无未找到的门店</h3></div>'}
  </main>`;
}

function loadCollectionMap() {
  const key=model.session?.amapJsKey;
  if (!key) return Promise.resolve(null);
  loadMap??=import('/amap-map.js').then(async module=>({module,amap:await module.loadAmap(key)})).catch(()=>{
    loadMap=null;
    return null;
  });
  return loadMap;
}

async function mountCollectionMap(instance) {
  const {panel,basemap}=instance;
  const options={basemap,onPlace:openPlace};
  const sdk=await loadCollectionMap();
  if (collectionMap!==instance) return;
  if (sdk) {
    try {
      instance.map=sdk.module.createAmapMap(panel,{...options,amap:sdk.amap,initial:instance.view});
      await instance.map.ready;
      return;
    } catch {
      if (collectionMap!==instance) return;
      instance.map?.destroy();
      instance.map=null;
      const surface=panel.querySelector('.map-surface');
      surface.replaceChildren();
      surface.className='map-surface';
    }
  }
  if (!basemap) panel.querySelector('.map-attribution').textContent='收藏点位预览';
  try {
    const {createCollectionMap}=await import('/collection-map.js');
    if (collectionMap!==instance) return;
    instance.map=createCollectionMap(panel,options);
    instance.map.update(instance.view);
  } catch {
    if (collectionMap===instance) panel.querySelector('.map-status').textContent='地图暂未加载，仍可从门店列表查看。';
  }
}

function syncCollectionMap() {
  const panel=root.querySelector('#collection-map');
  if (!panel) {
    collectionMap?.map?.destroy();
    collectionMap=null;
    return;
  }
  const authorById=new Map((view().authors||[]).map(author=>[author.id,author]));
  const points=filteredPoints().filter(point=>Number.isFinite(point.lng)&&Number.isFinite(point.lat)).map(point=>{
    const ids=new Set(model.source?[model.source]:(point.sources||[]).flatMap(sourceIds));
    const authors=[...ids].filter(id=>authorById.has(id)).map(id=>authorById.get(id));
    const author=authors[0];
    const origin={personal:ids.has('personal'),name:author?authorName(author):'',avatar:author?.avatar,more:authors.length-1};
    return {...point,origin};
  });
  const next={points,selected:model.selected,scope:[model.mode,model.city,model.source].join('/')};
  if (!collectionMap) {
    collectionMap={panel,basemap:model.session.map,view:next};
    mountCollectionMap(collectionMap);
    return;
  }
  collectionMap.view=next;
  collectionMap.map?.update(next);
}

function openPlace(id) {
  focusPlace=true;
  go('place/'+id);
}

function render() {
  if (!model.session?.username) {
    root.innerHTML = drawAuth();
    syncCollectionMap();
    art(document.querySelector('#intro-art'));
    return;
  }
  const active = document.activeElement;
  const restoreInput = ['place-search','author-link'].includes(active?.id) ? active.id : null;
  const selection = restoreInput ? [active.selectionStart,active.selectionEnd] : null;
  const pages = { import:drawImport, map:drawMap, place:drawMap, activity:drawActivity, review:drawReview, unmatched:drawUnmatched };
  const content=header()+(pages[model.page]||drawImport)();
  const currentMap=root.querySelector('.map-shell');
  if (currentMap&&['map','place'].includes(model.page)) {
    const template=document.createElement('template');
    template.innerHTML=content;
    root.querySelector('.app-header').replaceWith(template.content.querySelector('.app-header'));
    for (const selector of ['.page-head','.map-toolbar','.map-rail']) {
      currentMap.querySelector(selector).replaceWith(template.content.querySelector(selector));
    }
  } else root.innerHTML=content;
  if (restoreInput) {
    const box = document.getElementById(restoreInput);
    box?.focus();
    if (box?.setSelectionRange && selection[0] !== null) box.setSelectionRange(...selection);
  }
  syncCollectionMap();
  if (focusPlace) {
    focusPlace=false;
    root.querySelector('.place-detail h2')?.focus();
  }
}

function art(canvas) {
  if (!canvas) return;
  const ctx = canvas.getContext('2d'), w = canvas.width, h = canvas.height;
  ctx.fillStyle = '#e8e9df'; ctx.fillRect(0,0,w,h);
  const s = w / 850;
  ctx.save(); ctx.scale(s,h/620);
  ctx.fillStyle='#d5ded0';
  for(const [x,y,a,b] of [[62,53,154,90],[590,66,178,152],[332,410,134,96],[72,448,215,102],[697,365,129,199]]) {
    ctx.beginPath();ctx.roundRect(x,y,a,b,[28,42,58,25]);ctx.fill();
  }
  ctx.save();ctx.translate(425,310);ctx.rotate(-.20);ctx.translate(-425,-310);
  for(let i=-60;i<960;i+=43) {
    ctx.beginPath();ctx.strokeStyle=i%129===-60?'#b2bfae':'#f8f7ed';ctx.lineWidth=i%129===-60?4:3;
    ctx.moveTo(i,-40);ctx.bezierCurveTo(i-70,150,i+85,400,i-9,680);ctx.stroke();
  }
  for(let i=-38;i<740;i+=32) {
    ctx.beginPath();ctx.strokeStyle=i%128===-38?'#bac5b3':'#f5f5ec';ctx.lineWidth=i%128===-38?5:2;
    ctx.moveTo(-70,i);ctx.bezierCurveTo(250,i-80,520,i+65,940,i+5);ctx.stroke();
  }
  ctx.restore();
  ctx.beginPath();ctx.moveTo(-30,365);ctx.bezierCurveTo(197,465,177,141,398,193);
  ctx.bezierCurveTo(552,233,459,486,631,513);ctx.bezierCurveTo(710,540,808,444,888,411);
  ctx.strokeStyle='#f8f7ee';ctx.lineWidth=82;ctx.stroke();
  ctx.strokeStyle='#afcbd0';ctx.lineWidth=70;ctx.stroke();
  ctx.strokeStyle='#a2c2c7';ctx.lineWidth=47;ctx.stroke();
  ctx.setLineDash([3,9]);ctx.strokeStyle='#567f6b';ctx.lineWidth=3;ctx.beginPath();
  ctx.moveTo(171,211);ctx.bezierCurveTo(301,151,535,390,667,302);ctx.stroke();ctx.setLineDash([]);
  [[170,211,'#ac5838'],[667,302,'#ac5838'],[519,132,'#315847'],[281,477,'#315847']].forEach(([x,y,tone])=>pin(ctx,x,y,tone));
  ctx.restore();
}
function pin(ctx,x,y,color) {
  ctx.save();ctx.translate(x,y);ctx.rotate(Math.PI/4);ctx.fillStyle=color;ctx.strokeStyle='#fff9ed';ctx.lineWidth=2;
  ctx.beginPath();ctx.roundRect(-9,-11,18,18,[8,8,2,8]);ctx.fill();ctx.stroke();
  ctx.fillStyle='#fff9ed';ctx.beginPath();ctx.arc(0,-3,2.9,0,Math.PI*2);ctx.fill();ctx.restore();
}

window.addEventListener('message', event => {
  if (event.origin !== location.origin || event.source !== window || event.data?.from !== 'shidian-extension') return;
  const accepted = bridgeWaiting.get(event.data.id);
  if (accepted) { bridgeWaiting.delete(event.data.id); accepted(event.data); }
});
function extension(action, extra = {}) {
  return new Promise(resolve => {
    const id = crypto.randomUUID();
    const timeout = setTimeout(() => { bridgeWaiting.delete(id); resolve(null); },action==='ping'?750:action==='resume'?15000:6500);
    bridgeWaiting.set(id,value => { clearTimeout(timeout); resolve(value); });
    window.postMessage({ from:'shidian-web', id, action, ...extra },location.origin);
  });
}

async function detect(connect = false) {
  if (model.connecting) return;
  const ping = await extension('ping');
  const installed = Boolean(ping?.ok);
  const connected = installed && ping.connected && model.session?.username === ping.username;
  const changed = model.installed !== installed || model.connected !== connected;
  model.installed = installed;
  model.connected = connected;
  if (connect && !connected) {
    if (!installed) {
      model.installOpen = true; render(); toast('尚未检测到插件。加载插件后刷新本页，再连接。'); return;
    }
    model.connecting = true;
    render();
    try {
      const binding = await api('/api/pair',{deviceId:ping.deviceId});
      const result = await extension('connect',binding);
      if (!result?.connected) throw new Error('插件暂未连接，刷新本页后再试。');
      model.connected = true; model.installOpen = false; toast('插件已连接。现在可以打开收藏页。');
    } catch (err) { toast(err.message); }
    finally { model.connecting = false; render(); }
  } else if (changed) render();
}
async function refresh(renderIfChanged = true) {
  if (!model.session?.username) return;
  try {
    const data = await api('/api/state');
    const changed = JSON.stringify(model.data) !== JSON.stringify(data);
    model.data = data;
    if (changed && renderIfChanged && model.mode==='live') render();
  } catch { /* leave the last view visible during a short network interruption */ }
}
function routing() {
  const hash = location.hash.slice(1);
  model.selectedReview=null;
  if (hash.startsWith('place/')) {
    const id = hash.split('/')[1];
    model.selected = id;
    model.page = 'place';
  } else if (hash.startsWith('review/')) {
    model.selectedReview=hash.split('/')[1];
    model.selected=null;
    model.page='review';
  } else {
    model.selected = null;
    model.page = hash==='authors'?'import':['import','activity','map','review','unmatched'].includes(hash) ? hash : model.data?.places.length ? 'map' : 'import';
  }
  render();
  if (hash==='authors') root.querySelector('#author-guide-heading')?.focus();
  if (model.page==='import' && model.session?.username) detect();
}
function go(hash) {
  if (location.hash === '#' + hash) routing(); else location.hash = hash;
}

deleteImportDialog.addEventListener('submit',async event=>{
  if (event.submitter?.value!=='delete') return;
  event.preventDefault();
  const {id}=deleteImportDialog.dataset;
  const buttons=[...deleteImportDialog.querySelectorAll('button')];
  buttons.forEach(button=>button.disabled=true);
  deleteImportError.hidden=true;
  try {
    await api('/api/imports/'+id,undefined,'DELETE');
    deleteImportDialog.close();
    await refresh();
    document.querySelector('#imports-heading')?.focus();
    toast('任务已删除。');
  } catch (error) {
    deleteImportError.textContent=error.message;
    deleteImportError.hidden=false;
  } finally {
    buttons.forEach(button=>button.disabled=false);
  }
});
deleteImportDialog.addEventListener('cancel',event=>{
  if (deleteImportDialog.querySelector('button:disabled')) event.preventDefault();
});
window.addEventListener('hashchange',routing);
window.addEventListener('focus',() => { if (model.session?.username) { refresh(); if (model.page==='import') detect(); } });
root.addEventListener('input', event => {
  if (event.target.id==='author-link') {
    model.authorLink=event.target.value;
    return;
  }
  if (event.target.id !== 'place-search') return;
  model.query = event.target.value;
  const list = filteredPoints();
  document.querySelector('#rail-count').textContent=list.length;
  document.querySelector('#place-list').innerHTML = list.map(placeCard).join('') || '<li class="rail-empty">没有找到符合条件的门店。</li>';
  syncCollectionMap();
});
root.addEventListener('error',event=>{
  if (event.target.matches?.('.author-avatar img')) event.target.remove();
},true);
root.addEventListener('submit',async event => {
  if (event.target.id==='author-link-form') {
    event.preventDefault();
    const url=new URL(new FormData(event.target).get('url'));
    const profile= /^https:\/\/www\.xiaohongshu\.com\/user\/profile\/[a-f0-9]{24}\/?$/i.test(url.origin+url.pathname) ||
      /^https:\/\/www\.douyin\.com\/user\/MS4wLjAB[A-Za-z0-9_-]{8,172}\/?$/.test(url.origin+url.pathname);
    const short=['https://xhslink.com','https://v.douyin.com'].includes(url.origin)&&url.pathname!=='/';
    if (url.username||url.password||(!profile&&!short)) return toast('请粘贴小红书或抖音的作者主页链接。');
    if (profile) {
      for (const key of ['tab','subTab','showTab']) url.searchParams.delete(key);
    }
    window.open(url.href,'_blank','noopener,noreferrer');
    return;
  }
  if (event.target.id !== 'auth-form') return;
  event.preventDefault();
  const button = event.target.querySelector('button[type="submit"]');
  const problem = document.querySelector('#auth-error');
  problem.hidden = true; button.disabled = true;
  const values = Object.fromEntries(new FormData(event.target));
  if (model.auth==='register'&&model.session?.inviteRequired) values.invite=trialInvite;
  try {
    await api('/api/' + model.auth, values);
    model.session = await api('/api/session');
    await refresh(false);
    go(model.data?.places.length ? 'map' : 'import');
  } catch (error) { problem.textContent=error.message; problem.hidden=false; button.disabled=false; }
});

root.addEventListener('click',async event => {
  const control = event.target.closest('[data-action]');
  if (!control) return;
  const action = control.dataset.action;
  try {
    if (action==='auth-mode') { model.auth=control.dataset.mode; render(); document.querySelector('#username')?.focus(); }
    else if (action==='install-help') {
      model.installOpen=control.tagName==='A' || !model.installOpen;
      if (control.tagName==='A') setTimeout(render,0); else render();
    }
    else if (action==='copy-extension') {
      await navigator.clipboard.writeText('chrome://extensions/'); toast('已复制扩展管理地址。');
    }
    else if (action==='connect') await detect(true);
    else if (action==='extension-options') {
      if (!(await extension('options'))?.ok) toast('请更新拾店插件，或在 Chrome 扩展菜单中打开插件选项。');
    }
    else if (action==='logout') {
      await api('/api/logout',{}); await extension('disconnect');
      Object.assign(model,{session:{username:null},data:null,demo:null,mode:'live',installed:false,connected:false,auth:'login',city:'',source:'',query:'',authorLink:''});
      history.replaceState({},'',location.pathname); render();
    }
    else if (action==='demo') {
      model.demo=demoDefaults(await api('/api/demo')); model.mode='demo'; model.city=''; model.source=''; model.query=''; go('map');
    }
    else if (action==='import-demo') {
      control.disabled = true;
      await api('/api/demo/import',{});
      model.mode='live'; model.demo=null; model.city=''; model.query='';
      await refresh(false); go('map'); toast('已导入 3 条试跑收藏。');
    }
    else if (action==='leave-demo') {
      model.mode='live'; model.demo=null; model.city=''; model.query=''; go('import');
    }
    else if (action==='place') openPlace(control.dataset.id);
    else if (action==='back-map') go('map');
    else if (action==='city') { model.city=control.dataset.city; model.query=''; go('map'); }
    else if (action==='source') {
      model.source=control.dataset.source;
      go('map');
      root.querySelector('.source-chips [aria-pressed="true"]')?.focus({preventScroll:true});
    }
    else if (action==='retry') { await api('/api/imports/retry',{}); await refresh(); toast('已重新排队。'); }
    else if (action==='capture-import') {
      const batch=model.data?.batches.find(item=>item.id===control.dataset.id);
      if (!batch) return;
      control.disabled=true;
      if (model.data?.sourceMode!=='browser') {
        const result=await api('/api/imports/'+batch.id+'/resolve',{});
        await refresh();
        toast(result.screening?'这批内容已进入轻筛。':result.count?`已重新排队取材 ${result.count} 条。`:'本批当前没有需要重试取材的内容。');
      } else {
        const result=await extension('resume',{batchId:batch.id,platform:batch.platform,username:model.session.username});
        control.disabled=false;
        if (!result?.ok) throw new Error(result?.message||'补取原帖需要连接拾店插件。');
        if (result.needsPermission) toast(`请打开${label(batch.platform)}收藏页，点击拾店插件授权后开始。`);
        else {
          await refresh();
          toast(result.count?`已安排 ${result.count} 条收藏取材。`:'已检查本批的处理队列。');
        }
      }
    }
    else if (action==='delete-import') {
      const batch=model.data?.batches.find(item=>item.id===control.dataset.id);
      if (!batch) return;
      deleteImportDialog.dataset.id=batch.id;
      deleteImportError.hidden=true;
      const author=model.data.authors?.find(item=>item.id===batch.authorId);
      document.querySelector('#delete-import-summary').textContent=`${batchName(batch,author)} · ${formatter.format(batch.received)} · ${batch.count} 条`;
      deleteImportDialog.showModal();
    }
    else if (action==='retry-all-poi') {
      if (model.retryingAllPoi) return;
      model.retryingAllPoi=true;
      render();
      try {
        const {count,alreadyQueued}=await api('/api/unmatched/retry-all',{});
        await refresh();
        toast(alreadyQueued?'批量补查已在进行中。':count?`已将 ${count} 条未找到门店加入补查队列。`:'当前所有未找到门店已在补查队列中。');
      } finally { model.retryingAllPoi=false;render(); }
    }
    else if (action==='retry-poi') {
      const id=control.dataset.id;
      if (model.retryingPoi.has(id)) return;
      model.retryingPoi.add(id);
      render();
      try {
        const result=await api('/api/unmatched/'+id+'/retry',{});
        await refresh();
        toast(result.retrying?'搜索服务暂忙，稍后自动重试。':result.found?'已找到候选门店并放到地图上。':'这次补查仍未找到合适的门店。');
      } finally { model.retryingPoi.delete(id);render(); }
    }
    else if (action==='confirm') {
      const optionId = control.dataset.option || null;
      if (model.mode==='demo') {
        const choices=adjustable(model.demo);
        const index = choices.findIndex(item=>item.id===control.dataset.review);
        if (index < 0) return;
        const item = choices[index];
        const chosen = item.options.find(point=>point.id===optionId);
        if (!chosen) return;
        item.selected=chosen;
        item.source={...item.source,branchChoice:item.id,tentative:false};
        for (const point of model.demo.places) point.sources=point.sources.filter(source=>source.branchChoice!==item.id);
        model.demo.places=model.demo.places.filter(point=>point.sources.length);
        const matching=model.demo.places.find(point=>point.id===optionId);
        if (matching) matching.sources.push(item.source);
        else if (chosen) model.demo.places.push({...chosen,sources:[item.source]});
      } else {
        await api('/api/review/' + control.dataset.review,{optionId}); await refresh();
      }
      go('place/'+optionId);
      toast('地图已更新。');
    }
  } catch (error) { control.disabled = false; toast(error.message); }
});

async function reconnect() {
  try {
    model.session = await api('/api/session');
    if (model.session.inviteRequired&&!trialInvite) model.auth='login';
    if (/^#(?:map$|place\/)/.test(location.hash)) loadCollectionMap();
    await refresh(false);
    routing();
    polling = setInterval(() => { if (!document.hidden) refresh(); }, 3500);
  } catch {
    if (!model.session) root.innerHTML = '<main class="initial"><h1>正在重新连接拾店</h1><p role="status">服务恢复后页面会自动打开。</p></main>';
    reconnectTimer=setTimeout(reconnect,3000);
  }
}
window.addEventListener('pagehide',()=>{
  clearInterval(polling);
  clearTimeout(reconnectTimer);
});
window.addEventListener('pageshow',event=>{if (event.persisted) reconnect();});
await reconnect();
