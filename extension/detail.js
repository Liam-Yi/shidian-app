(() => {
  const W = globalThis;
  const selectors = {
    xiaohongshu: {
      root: '#noteContainer, .note-container, [data-testid="note-detail"]',
      title: '#detail-title, .note-content .title, .note-title, h1',
      caption: '#detail-desc, .note-content .desc, [data-testid="note-description"], [data-testid="note-desc"], .note-desc',
      gallery: '.swiper, .swiper-container, [data-testid="note-gallery"], .note-slider, .carousel, figure',
    },
    douyin: {
      root: '[data-e2e="video-detail"], [data-e2e="note-detail"], [data-e2e="aweme-detail"]',
      title: '[data-e2e="video-title"], [data-e2e="note-title"], h1',
      caption: '[data-e2e="video-desc"], [data-e2e="note-desc"], [data-e2e="aweme-desc"], [data-e2e="video-description"], [data-e2e="detail-video-info"] h1, .note-desc',
      gallery: '[data-e2e="note-gallery"], [data-e2e="slide-list"], .swiper, .swiper-container, .carousel, figure',
    },
  };
  const delay = ms => new Promise(resolve => setTimeout(resolve,ms));
  const text = (raw,max=18000) => typeof raw==='string' ? raw.replace(/[\u200b\ufeff]/g,'')
    .split('\n').map(line=>line.replace(/[\t\u00a0 ]+/g,' ').trim()).filter(Boolean).join('\n').trim().slice(0,max) : '';
  const elementText = element => text(element?.innerText || element?.textContent || '');
  const meta = key => document.querySelector('meta[property="' + key + '"],meta[name="' + key + '"]')?.content || '';
  const readTop = (element,selector) => [...element.querySelectorAll(selector)].map(elementText).find(Boolean) || '';

  function http(raw) {
    try {
      const absolute = new URL(raw,location.href);
      return raw && absolute.protocol==='https:' && !absolute.username && !absolute.password ? absolute.href : '';
    } catch { return ''; }
  }
  function dedup(values) {
    const stable=new Map();
    for (const raw of values) {
      const url=http(raw);
      if (!url) continue;
      const parsed=new URL(url);
      const key=parsed.hostname + parsed.pathname;
      if (!stable.has(key)) stable.set(key,url);
    }
    return [...stable.values()];
  }
  function idFrom(raw) {
    try {
      const url=new URL(raw,location.href);
      if (url.hostname==='www.douyin.com') return url.pathname.match(/^\/(?:video|note)\/(\d{15,23})\/?$/)?.[1] || '';
      if (url.hostname==='www.xiaohongshu.com') return url.pathname.match(/^\/(?:explore|discovery\/item)\/([a-f\d]{24})\/?$/i)?.[1] || '';
    } catch { /* not a platform permalink */ }
    return '';
  }
  function structured(id) {
    const valid=[];
    function inspect(node,depth) {
      if (depth>3 || !node || typeof node!=='object') return;
      if (Array.isArray(node)) { node.slice(0,40).forEach(row=>inspect(row,depth+1)); return; }
      if (node['@graph']) inspect(node['@graph'],depth+1);
      if (!['VideoObject','ImageObject','SocialMediaPosting','ImageGallery','Article'].some(type=>[node['@type']].flat().includes(type))) return;
      const declared=(typeof node.url==='string' && node.url) || (typeof node.mainEntityOfPage==='string' && node.mainEntityOfPage) ||
        node.mainEntityOfPage?.['@id'] || '';
      if (declared && idFrom(declared)!==id) return;
      valid.push(node);
    }
    for (const block of [...document.querySelectorAll('script[type="application/ld+json"]')].slice(0,12)) {
      if (block.textContent.length>350000) continue;
      try { inspect(JSON.parse(block.textContent),0); } catch { /* a site has malformed public metadata */ }
    }
    const exact=valid.filter(node=>idFrom(node.url || node.mainEntityOfPage?.['@id'])===id);
    return exact.length ? exact : valid.length===1 ? valid : [];
  }
  function album(scope,rule) {
    const slideSelector='.swiper-slide:not(.swiper-slide-duplicate),[aria-roledescription="slide"],.dySwiperSlide';
    const visibleSlides=[...scope.querySelectorAll('.dySwiperSlide')];
    const candidates=[...scope.querySelectorAll(rule.gallery)].filter(el=>el.querySelector('img'));
    const best=visibleSlides[0]?.parentElement || candidates.sort((a,b)=>b.querySelectorAll('img').length-a.querySelectorAll('img').length)[0];
    if (!best) return { expected:null, images:[] };
    function allowedImage(img) {
      return !img.closest('[class*="avatar" i],[data-e2e*="avatar" i],[class*="emoji" i]') &&
        (!img.naturalWidth || img.naturalWidth>=140) && (!img.naturalHeight || img.naturalHeight>=100);
    }
    const slides=[...best.querySelectorAll(slideSelector)];
    const primary=slides.length ? slides.map(slide=>[...slide.querySelectorAll('img')].find(allowedImage)).filter(Boolean) :
      [...best.querySelectorAll('img')].filter(allowedImage);
    const images=dedup(primary.map(img=>img.currentSrc || img.src));
    const explicit=best.querySelector('[data-total], [aria-current="true"][aria-setsize]');
    const total=Number(explicit?.dataset.total || explicit?.getAttribute('aria-setsize'));
    const counterText=[...best.querySelectorAll('[class*="pagination" i], [class*="counter" i], [data-e2e*="count"]')]
      .map(elementText).find(s=>/^\s*\d+\s*[/／]\s*\d+\s*$/.test(s));
    const fraction=Number(counterText?.split(/[/／]/)[1]);
    const expected=[total,fraction,slides.length].find(n=>Number.isInteger(n) && n>=1 && n<=40) ?? null;
    return { expected, images };
  }
  function collectTags(caption, scope, structuredData) {
    const topicLinks=[...scope.querySelectorAll('a[href*="/search/"],a[href*="/hashtag/"],a[href*="keyword="],a[data-e2e*="tag"]')]
      .map(elementText).filter(s=>s.startsWith('#'));
    const tags=new Set();
    const raw=[...topicLinks,caption,...structuredData.flatMap(item=>typeof item.keywords==='string' ? item.keywords.split(/[,，]/) : Array.isArray(item.keywords) ? item.keywords : [])];
    for (const content of raw) {
      for (const match of String(content).matchAll(/(?:^|[^\p{L}\p{N}])#([\p{L}\p{M}\p{N}_·.-]{1,80})(?:\[话题\])?/gu)) tags.add(match[1]);
    }
    for (const item of structuredData) {
      const values=Array.isArray(item.keywords)?item.keywords:typeof item.keywords==='string'?item.keywords.split(/[,，]/):[];
      for (const value of values) {
        const name=text(value,80).replace(/^#|#$/g,'').trim();
        if (name) tags.add(name);
      }
    }
    return [...tags].slice(0,80);
  }
  function noteCaption(root) {
    const compact=value=>text(value).replace(/[^\p{L}\p{N}]/gu,'');
    const prefix=[meta('description'),document.title.replace(/\s+-\s+抖音$/,'')]
      .map(value=>compact(value).slice(0,18)).filter(value=>value.length>=12);
    if (!prefix.length) return null;
    const matches=[...root.querySelectorAll('span')].slice(0,900).filter(node=>node.getClientRects().length)
      .map(node=>({node,body:elementText(node)}))
      .filter(({body})=>prefix.some(start=>compact(body).startsWith(start)));
    return matches.sort((a,b)=>b.body.length-a.body.length)[0]?.node || null;
  }
  function capture(item) {
    const rule=selectors[item.platform];
    const permalink=document.querySelector('link[rel="canonical"]')?.href || meta('og:url');
    if (idFrom(location.href)!==item.id || (idFrom(permalink) && idFrom(permalink)!==item.id)) {
      return { reason:'wrong_post' };
    }
    const data=structured(item.id);
    const placed=document.querySelector(rule.root) || document.querySelector('main article');
    const scope=placed || document;
    const douyin=item.platform==='douyin';
    const note=douyin && location.pathname.startsWith('/note/');
    const title=text(readTop(scope,rule.title) || data.find(d=>d.name)?.name || meta('og:title') ||
      (douyin && placed ? document.title.replace(/\s+-\s+抖音$/, '') : ''),450);
    const captionNode=scope.querySelector(rule.caption) || (note && placed ? noteCaption(placed) : null);
    const description=elementText(captionNode) || text(data.find(d=>d.articleBody || d.description)?.articleBody ||
      data.find(d=>d.description)?.description || meta('og:description') || meta('description'));
    const boilerplate=/^(?:抖音(?:短视频)?|小红书|小紅書|小红书 - 你的生活指南|记录美好生活|你的生活指南)$/i;
    const caption=boilerplate.test(description) ? '' : description;

    const players=note ? [] : [...scope.querySelectorAll('video')].filter(video=>
      (placed || video.closest('main')) && !video.closest('[data-e2e="related-video"], [data-e2e="recommend-video"]'));
    const videoLinks=note ? [] : dedup([
      ...players.flatMap(video=>[video.currentSrc,video.getAttribute('src'),...Array.from(video.querySelectorAll('source[src]'),s=>s.src)]),
      ...data.filter(d=>[d['@type']].flat().includes('VideoObject')).map(d=>d.contentUrl),
      meta('og:video:secure_url'),meta('og:video:url'),meta('og:video'),
    ]);
    const covers=dedup([...players.map(video=>video.poster),meta('og:image:secure_url'),meta('og:image'),
      ...data.flatMap(d=>[d.thumbnailUrl].flat())]);
    const gallery=placed ? album(placed,rule) : {expected:null,images:[]};
    const structuredImages=dedup(data.flatMap(d=>
      [d.image, d['@type']==='ImageObject'?d.contentUrl:undefined].flat().map(value=>typeof value==='string'?value:value?.contentUrl || value?.url)));
    const galleryImages=gallery.images.length ? gallery.images : structuredImages;
    const expected=gallery.expected ?? (structuredImages.length>1 && !gallery.images.length ? structuredImages.length : null);
    const videoType=!note && (item.kind==='video' || players.length>0 || videoLinks.length>0 || /video/i.test(meta('og:type')));
    const tracks=players.flatMap(player=>Array.from(player.textTracks || []))
      .filter(track=>['captions','subtitles'].includes(track.kind))
      .map(track=>[...Array.from(track.cues || [])].map(cue=>cue.text).filter(Boolean).join('\n'));
    const transcript=text(tracks.find(Boolean),24000);
    const hostname=location.hostname;
    const reason=videoType && !videoLinks.length && players.some(player=>(player.currentSrc || player.src).startsWith('blob:'))
      ? 'opaque_video' : !caption && !videoLinks.length && !galleryImages.length ? 'unavailable' : '';
    return {
      title:boilerplate.test(title)?'':title,caption,captionObserved:Boolean(captionNode || data.some(item=>item.articleBody)),hashtags:collectTags(caption,scope,data),
      kind:videoType?'video':item.kind==='image'||galleryImages.length?'image':'unknown',
      videos:videoLinks.slice(0,7),images:videoType?[]:galleryImages.slice(0,30),
      covers:(videoType?dedup([...covers,...structuredImages]):covers).slice(0,3),
      expectedImages:expected, transcript,
      duration:players.map(player=>player.duration).find(Number.isFinite) || 0,
      sourceHost:hostname,capturedAt:new Date().toISOString(),reason,
    };
  }
  W.shidianReadDetail = async (item,waitMs=6500) => {
    let last;
    let best;
    let videoSeenAt=0;
    const videos=new Set();
    const until=Date.now()+waitMs;
    const score=snapshot=>Number(Boolean(snapshot.caption))*3+(snapshot.videos?.length || 0)*4+(snapshot.images?.length || 0)+Number(Boolean(snapshot.expectedImages));
    do {
      last=capture(item);
      if (last.reason==='wrong_post') break;
      if (last.videos.length) {
        videoSeenAt ||= Date.now();
        for (const url of last.videos) videos.add(url);
      }
      if (!best || score(last)>=score(best)) best=last;
      if (last.captionObserved && (last.kind==='video' ? videoSeenAt && Date.now()-videoSeenAt>=1000 :
        last.expectedImages && last.images.length>=last.expectedImages)) break;
      if (Date.now()<until) await delay(400);
    } while(Date.now()<until);
    return best ? {...best,videos:[...videos].reverse().slice(0,7)} : last;
  };
})();
