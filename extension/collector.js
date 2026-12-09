(async () => {
  const panelId = 'poi-collection-export-panel';
  if (document.getElementById(panelId)?.dataset.running === 'true') return;
  document.getElementById(panelId)?.remove();

  const host = location.hostname;
  const platform = host === 'www.xiaohongshu.com' ? 'xiaohongshu' : 'douyin';
  const platformName = platform === 'xiaohongshu' ? '小红书' : '抖音';
  const initialUrl = location.href;
  const params = new URLSearchParams(location.search);
  const tab = platform === 'xiaohongshu' ? params.get('tab') : params.get('showTab');
  const clean = (value) => (value ?? '').replace(/\s+/g, ' ').trim();
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  const panel = document.createElement('div');
  panel.id = panelId;
  panel.dataset.running = 'true';
  panel.style.setProperty('all', 'initial');
  panel.style.cssText += 'position:fixed;bottom:22px;right:22px;z-index:2147483647;width:min(360px,calc(100vw - 44px));';
  const shadow = panel.attachShadow({ mode: 'open' });
  shadow.innerHTML = `
    <style>
      :host { color-scheme:light }
      section { border:1px solid #bfd3cb; border-radius:14px; background:#fff;
        color:#132b23; padding:17px; box-shadow:0 6px 28px #10261a30;
        font:14px/1.5 system-ui,sans-serif }
      strong { display:block; font-size:16px }
      p { margin:6px 0 12px }
      button { font:inherit; border:1px solid #b0c7bc; background:#eff7f3;
        color:#174536; padding:5px 12px; border-radius:8px; cursor:pointer }
      button:focus-visible { outline:2px solid #196a51; outline-offset:2px }
    </style>
    <section aria-label="拾店同步">
      <strong>拾店 · 同步地点</strong>
      <p role="status" aria-live="polite"></p>
      <button type="button">停止并同步已读内容</button>
      <a hidden target="_blank" rel="noopener">返回拾店 →</a>
      <button type="button" class="settings" hidden>采集设置</button>
    </section>`;
  const status = shadow.querySelector('p');
  const stop = shadow.querySelector('button');
  const back = shadow.querySelector('a');
  const settings = shadow.querySelector('.settings');
  settings.addEventListener('click',()=>chrome.runtime.sendMessage({type:'open-collection-settings'}).catch(()=>{}));
  let cancelled = false;
  stop.addEventListener('click', () => {
    if (panel.dataset.running === 'true') cancelled = true;
    else if (retrySync) retrySync();
    else panel.remove();
  });
  back.addEventListener('click', async event => {
    if (!saveManually) return;
    event.preventDefault();
    const backup = saveManually;
    if (backup) {
      backup();
      saveManually = null;
      retrySync = null;
      stop.textContent = '关闭';
      show('已请求浏览器保存 JSON。');
    }
  });
  document.documentElement.append(panel);
  const show = (message) => { status.textContent = message; };

  const isXhsProfile = platform === 'xiaohongshu' && /^\/user\/profile\/[\da-f]{24}\/?$/i.test(location.pathname);
  const isDouyinSelf = platform === 'douyin' && /^\/user\/self\/?$/.test(location.pathname);
  const isDouyinProfile = platform === 'douyin' && /^\/user\/MS4wLjAB[A-Za-z0-9_-]{8,172}\/?$/.test(location.pathname);
  const isFavorites = isXhsProfile && tab === 'fav' && (!params.has('subTab') || params.get('subTab') === 'note')
    || isDouyinSelf && tab === 'favorite_collection';
  const isLikes = isXhsProfile && ['like', 'liked', 'likes'].includes(tab)
    || isDouyinSelf && ['like', 'liked', 'likes'].includes(tab);
  const authorPage = !isFavorites&&!isLikes&&(
    isXhsProfile&&[null,'note','notes','posted','post'].includes(tab) ||
    isDouyinProfile&&[null,'post','posts'].includes(tab));
  const source = authorPage?'author':isLikes?'liked':'saved';
  const listLabel = authorPage ? (platform==='xiaohongshu'?'笔记':'作品') : isLikes?'点赞':'收藏';
  const records = new Map();
  let limit=150;
  let author;
  let expectedCount = null;
  let saveManually;
  let retrySync;
  let listAtBottom;

  function sourceLink(anchor) {
    const url = new URL(anchor.href, location.origin);
    if (url.origin !== location.origin) return null;
    const match = platform === 'xiaohongshu'
      ? url.pathname.match(/^(?:\/explore|\/discovery\/item|\/user\/profile\/[\da-z]+)\/([\da-z]{16,36})\/?$/i)
      : url.pathname.match(/^\/(video|note)\/(\d{15,23})\/?$/);
    if (!match) return null;
    const id = platform === 'xiaohongshu' ? match[1] : match[2];
    const viewParams = new URLSearchParams();
    if (platform === 'xiaohongshu' && url.searchParams.has('xsec_token')) {
      for (const key of ['xsec_token', 'xsec_source']) {
        const value=url.searchParams.get(key);
        if (value&&value.length<=(key==='xsec_token'?1399:48)) viewParams.set(key,value);
      }
    }
    return {
      id,
      ...(viewParams.has('xsec_token')&&viewParams.toString().length<=1600 ? { viewUrl: `${url.origin}${url.pathname}?${viewParams}` } : {}),
      url: platform === 'xiaohongshu'
        ? `https://www.xiaohongshu.com/explore/${id}`
        : `https://www.douyin.com/${match[1]}/${id}`,
      kind: platform === 'xiaohongshu' ? 'unknown' : match[1] === 'video' ? 'video' : 'image'
    };
  }

  const visible=el=>Boolean(el?.getClientRects().length)&&!el.closest('[hidden], [aria-hidden="true"]');
  function authorList() {
    if (platform==='douyin') {
      const profile=document.querySelector('[data-e2e="user-detail"]');
      const selected=[...(profile?.querySelectorAll('[role="tab"][aria-selected="true"], [role="tab"].semi-tabs-tab-active')||[])].filter(visible);
      if (!selected.length||selected.some(el=>!/^作品(?:\s*[\d,.万]+)?$/.test(clean(el.innerText)))) return null;
      return [...profile.querySelectorAll('[data-e2e="user-post-list"]')].find(visible)||null;
    }
    const active=[...document.querySelectorAll('.xhs-user-page-primary-tabs .reds-tab-item.active, [role="tab"][aria-selected="true"], .user-tabs .active, .user-tabs .active-tab, .user-tabs .active-item')].filter(visible);
    if (active.some(el=>/^(收藏|赞过|点赞|喜欢)/.test(clean(el.innerText)))) return null;
    const published=[...document.querySelectorAll('#userPostedFeeds, .user-posted-feeds')].find(visible);
    if (published) return published;
    if (!active.some(el=>/^笔记(?:\s|$)/.test(clean(el.innerText)))) return null;
    const grids=[...document.querySelectorAll('.user-page .feeds-container, .user-page .note-list, #userPage .feeds-container')]
      .filter(el=>visible(el)&&el.querySelector('section.note-item'));
    return grids.length===1?grids[0]:null;
  }

  function readAuthor() {
    const header=platform==='douyin'
      ? document.querySelector('[data-e2e="user-detail"]')
      : document.querySelector('.user-info, .user-page .info-part, .user-page .user-info-container');
    const nameNode=header?.querySelector(platform==='douyin'?'[data-e2e="user-info"] h1, h1':'.user-name, .nickname, h1, [class*="user-name"]');
    const avatar=header?.querySelector(platform==='douyin'?'[data-e2e="user-avatar"] img, img[class*="avatar"], img':'.avatar-wrapper img, img.user-image, img.avatar, [class*="avatar"] img, img');
    return {id:location.pathname.split('/').filter(Boolean).at(-1),name:clean(nameNode?.innerText),url:initialUrl,
      avatar:avatar?.currentSrc||avatar?.src||''};
  }

  function cards(scope) {
    const selector = platform === 'xiaohongshu'
      ? 'section.note-item a[href], a.cover[href], a[href*="/explore/"], a[href*="/discovery/item/"], a[href*="/user/profile/"]'
      : 'a[href*="/video/"], a[href*="/note/"]';
    if (!scope) return [];
    return [...scope.querySelectorAll(selector)].filter(anchor=>visible(anchor)&&/^https?:$/.test(anchor.protocol));
  }

  function readCards(scope) {
    const anchors = cards(scope);
    let first;
    for (const anchor of anchors) {
      const link = sourceLink(anchor);
      if (!link) continue;
      first ??= anchor;
      const card = platform === 'xiaohongshu'
        ? anchor.closest('section.note-item, .note-item') ?? anchor.parentElement
        : anchor.closest('li,[data-e2e="user-post-item"]') ?? anchor;
      const titleNode = platform === 'xiaohongshu'
        ? card.querySelector('a.title, .title') : card.querySelector('[data-e2e="video-desc"], [title]');
      const cardText = platform === 'douyin' ? anchor.innerText.replace(/^(?:(?:置顶|热点)\s*\n\s*)?(?:\s*[\d.,]+[万亿]?[^\S\n]*\n)+/, '') : '';
      const title = clean(titleNode?.getAttribute('title') || titleNode?.textContent || anchor.getAttribute('title')
        || anchor.getAttribute('aria-label') || cardText).slice(0,450);
      const kind = platform === 'xiaohongshu' && card.matches('.note-item')
        ? (card.querySelector('.play-icon, [class*="play-icon"], [class*="video-icon"]') ? 'video' : 'image')
        : link.kind;
      const previous = records.get(link.id);
      if (!previous&&records.size<limit) records.set(link.id, { ...link, kind, title });
      else if (previous) {
        if (!previous.title && title) previous.title = title;
        if (!previous.viewUrl && link.viewUrl) previous.viewUrl = link.viewUrl;
        if (previous.kind === 'unknown') previous.kind = kind;
      }
    }
    return first;
  }

  function visibleExact(pattern,scope=document) {
    return [...scope.querySelectorAll('span, button, a, div, p')].find((el) =>
      el.childElementCount === 0 && pattern.test(clean(el.textContent)) && el.getClientRects().length);
  }

  function updateExpected() {
    if (platform !== 'xiaohongshu' || !isFavorites) return;
    const label = visibleExact(/^笔记\s*[·・]\s*[\d,]+$/);
    if (label) expectedCount = Number(clean(label.textContent).match(/[\d,]+$/)[0].replaceAll(',', ''));
  }

  function scrollContainer(anchor) {
    for (let parent = anchor?.parentElement; parent && parent !== document.body; parent = parent.parentElement) {
      if (/(auto|scroll)/.test(getComputedStyle(parent).overflowY) && parent.clientHeight > 200
          && parent.scrollHeight > parent.clientHeight + 12) return parent;
    }
    return document.scrollingElement;
  }

  async function finish(reason) {
    if (panel.dataset.running !== 'true') return;
    panel.dataset.running = 'false';
    stop.textContent = '关闭';
    settings.hidden = false;
    if (!records.size && (authorPage || !['count_matched', 'empty_list'].includes(reason))) {
      show(reason==='wrong_page'||authorPage
        ? `请打开${platformName}的个人收藏页或作者主页的「${platform==='xiaohongshu'?'笔记':'作品'}」标签后再点拾店。只同步网页能看到的内容。`
        : `没有读到${listLabel}，请打开列表后再试。`);
      return;
    }
    const complete = ['count_matched', 'explicit_page_end', 'empty_list'].includes(reason);
    const exportedAt = new Date().toISOString();
    const result = {
      schemaVersion: 1,
      platform,
      source,
      ...(author&&{author}),
      scope: platform === 'xiaohongshu' ? 'notes' : 'posts',
      exportedAt,
      verification: {
        status: complete ? 'complete_web_list' : 'unverified_or_partial',
        reason,
        expectedCount,
        exportedCount: records.size,
        listAtBottom
      },
      items: [...records.values()]
    };
    result.clientBatch = crypto.randomUUID();
    const data = JSON.stringify(result, null, 2);
    const filename = `poi-${platform}-${source}-${exportedAt.replace(/[:.]/g, '-')}.json`;
    async function backup() {
      try {
        if ((await chrome.runtime.sendMessage({ type:'save-collection', filename, data }))?.ok) return;
      } catch { /* extension reloaded */ }
      const file = document.createElement('a');
      file.href = URL.createObjectURL(new Blob([data], { type:'application/json' }));
      file.download = filename;
      file.click();
      setTimeout(() => URL.revokeObjectURL(file.href), 60000);
    }
    async function send() {
      retrySync = null;
      stop.disabled = true;
      back.hidden = true;
      show(`已读取 ${records.size} 条，正在同步到拾店…`);
      let response;
      try { response = await chrome.runtime.sendMessage({ type:'sync-collection', batch:result }); }
      catch { /* keep the collected batch for a retry */ }
      stop.disabled = false;
      if (response?.ok) {
        saveManually = null;
        stop.textContent = '关闭';
        back.href = response.home;
        back.hidden = false;
        back.textContent = '查看处理进度 →';
        const status=response.paused ? '索引已保存，等待恢复取材和分析。' :
          response.manualStart ? '回拾店的处理进度页点击「开始分析」。' :
          response.originalCount ? '拾店正在后台读取原帖，可以离开此页，保持浏览器打开。' : '可回拾店查看处理进度。';
        const prefix=author ? `已同步 ${author.name||'该作者'} 的 ${response.count} 条${listLabel}。` : `已同步 ${response.count} 条。`;
        show(prefix+(reason==='item_limit'?`已达到单次上限 ${limit} 条。`:'')+status);
        return;
      }
      retrySync = send;
      saveManually = backup;
      stop.textContent = '重试同步';
      back.href = '#';
      back.hidden = false;
      back.textContent = '保存本次索引';
      show(response?.message || '同步暂未完成。此页保留了已读取的内容。');
    }
    await send();
  }

  async function run() {
    if (!isFavorites && !isLikes && !authorPage) {
      finish('wrong_page');
      return;
    }
    show(`正在读取${platformName}的${listLabel}列表…`);
    const {maxItems}=await chrome.storage.local.get('maxItems');
    if (Number.isInteger(maxItems)&&maxItems>=1&&maxItems<=2000) limit=maxItems;
    await wait(600);
    if (isXhsProfile&&(isFavorites||isLikes)) {
      const self=[...document.querySelectorAll('a[href^="/user/profile/"]')]
        .find(anchor=>visible(anchor)&&clean(anchor.innerText)==='我'&&/^\/user\/profile\/[a-f0-9]{24}\/?$/i.test(anchor.pathname));
      if (self&&self.pathname.replace(/\/$/,'')!==location.pathname.replace(/\/$/,'')) return finish('wrong_page');
    }
    let scope=authorPage?authorList():document;
    for (let retry=0;authorPage&&location.href===initialUrl&&!cancelled&&!cards(scope).length&&retry<6;retry++) {
      await wait(500);
      scope=authorList();
    }
    if (location.href!==initialUrl||cancelled) return finish('page_changed');
    if (authorPage) author=readAuthor();
    updateExpected();
    const first = readCards(scope);
    if (!first) {
      if (expectedCount === 0) finish('empty_list');
      else finish('no_cards');
      return;
    }
    const scroller = platform === 'xiaohongshu' ? document.scrollingElement : scrollContainer(first);
    const startingScrollTop = scroller.scrollTop;
    let lastCount = -1;
    let idleAtBottom = 0;
    let reason = 'time_limit';
    let testedBottomAgain = false;
    const step = Math.max(220, Math.floor(scroller.clientHeight * (platform === 'xiaohongshu' ? 0.45 : 0.8)));
    try {
      for (let turns = 0; turns < 1000; turns++) {
        if (cancelled || location.href !== initialUrl || (authorPage&&authorList()!==scope)) {
          reason = cancelled ? 'cancelled' : 'page_changed';
          break;
        }
        readCards(scope);
        show(`${author?.name?`${author.name} · `:''}已读 ${records.size} / ${Math.min(limit,expectedCount??limit)} 条。正在加载${listLabel}列表…`);
        if (records.size === expectedCount) {
          reason = 'count_matched';
          break;
        }
        if (records.size>=limit) {
          reason='item_limit';
          break;
        }
        if (turns===0&&startingScrollTop>0) {
          scroller.scrollTop=0;
          await wait(350);
          continue;
        }
        const atBottom = scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop < 10;
        if (atBottom && records.size === lastCount) idleAtBottom++;
        else idleAtBottom = 0;
        lastCount = records.size;
        if (idleAtBottom >= 2 && visibleExact(/^(已加载全部|已全部加载|(?:暂时|已经)?没有更多(?:内容|收藏|作品)?(?:了)?|已经到底了|到底啦)[。~～!！…]*$/,scope)) {
          reason = expectedCount === null ? 'explicit_page_end' : 'count_mismatch';
          break;
        }
        if (platform === 'xiaohongshu' && expectedCount > records.size && idleAtBottom >= 5 && !testedBottomAgain) {
          testedBottomAgain = true;
          scroller.scrollBy({ top: -step, behavior: 'instant' });
          await wait(750);
          continue;
        }
        if (idleAtBottom >= 16) {
          reason = expectedCount === null ? 'no_more_cards_observed' : 'count_mismatch';
          break;
        }
        scroller.scrollBy({ top: step, behavior: 'instant' });
        await wait(atBottom ? 1000 : 350);
      }
    } finally {
      listAtBottom = {
        reached: scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop < 10,
        visibleCards: platform === 'xiaohongshu'
          ? [...document.querySelectorAll('section.note-item')].filter((card) => card.getClientRects().length).length
          : new Set(cards(scope).map(sourceLink).filter(Boolean).map((link) => link.id)).size
      };
      if (location.href === initialUrl) scroller.scrollTop = startingScrollTop;
    }
    finish(reason);
  }

  run().catch(() => finish('read_error'));
})();
