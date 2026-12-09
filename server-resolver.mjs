import { mediaUrl } from './vendors.mjs';

const hosts={douyin:'www.douyin.com',xiaohongshu:'www.xiaohongshu.com'};
const list=value=>Array.isArray(value)?value:[];
const string=value=>typeof value==='string'?value.trim():'';
const urls=values=>[...new Set(values.flatMap(value=>{
  if (typeof value==='string') return [mediaUrl(value)];
  if (Array.isArray(value)) return value.map(mediaUrl);
  return [mediaUrl(value?.url),...list(value?.urlList||value?.url_list).map(mediaUrl)];
}).filter(Boolean))];
const decode=value=>value.replace(/&(?:amp|quot|apos|lt|gt|#\d{1,7}|#x[0-9a-f]{1,6});/gi,entity=>{
  const code=entity.slice(1,-1);
  const names={amp:'&',quot:'"',apos:"'",lt:'<',gt:'>'};
  if (Object.hasOwn(names,code)) return names[code];
  const number=code[1]?.toLowerCase()==='x'?parseInt(code.slice(2),16):Number(code.slice(1));
  return Number.isInteger(number)&&number>=0&&number<=0x10ffff?String.fromCodePoint(number):entity;
});

function attributes(source) {
  return Object.fromEntries([...source.matchAll(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g)]
    .map(([,key,a,b,c])=>[key.toLowerCase(),decode(a??b??c??'')]));
}

function permalink(raw,platform,id) {
  try {
    const url=new URL(raw);
    const path=platform==='douyin'?/^\/(?:video|note)\/(\d{15,23})\/?$/:
      /^\/(?:explore|discovery\/item)\/([a-f\d]{24})\/?$/i;
    if (url.protocol==='https:'&&url.hostname===hosts[platform]&&!url.port&&!url.username&&!url.password&&
      url.pathname.match(path)?.[1]===id) return url;
  } catch { /* an input link must match the expected platform and post */ }
  return null;
}

function readJSON(raw) {
  try { return JSON.parse(raw); } catch { return undefined; }
}

function* scripts(html) {
  for (const [,attrs,body] of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)) {
    const a=attributes(attrs);
    const raw=body.trim();
    if (a.type==='application/ld+json') {
      yield {format:'schema',value:readJSON(raw)};
    } else if (a.id==='RENDER_DATA') {
      try { yield {format:'state',value:readJSON(decodeURIComponent(raw))}; } catch { /* invalid encoded state */ }
    } else if (a.type==='application/json') {
      yield {format:'state',value:readJSON(raw)};
    } else if (/^(?:window\.)?__INITIAL_STATE__\s*=/.test(raw)) {
      const json=raw.replace(/^(?:window\.)?__INITIAL_STATE__\s*=\s*/,'').replace(/;\s*$/,'');
      yield {format:'state',value:readJSON(json)||readJSON(json.replace(/:\s*undefined(?=\s*[,}])/g,':null'))};
    } else if (raw.startsWith('self.__pace_f.push(')) {
      const payload=readJSON(raw.slice('self.__pace_f.push('.length).replace(/\)\s*;?$/,''));
      if (payload?.[0]!==1||typeof payload[1]!=='string') continue;
      for (const row of payload[1].split('\n')) {
        const data=row.match(/^[\da-f]+:([\[{].*)$/i)?.[1];
        if (data) yield {format:'state',value:readJSON(data)};
      }
    }
  }
}

function scan(root,check) {
  const stack=[root];
  let inspected=0;
  while (stack.length&&inspected++<25000) {
    const item=stack.pop();
    if (!item||typeof item!=='object') continue;
    if (!Array.isArray(item)) {
      const found=check(item);
      if (found) return found;
    }
    for (const value of Object.values(item)) if (value&&typeof value==='object') stack.push(value);
  }
}

function douyinDetail(value,id) {
  return scan(value,item=>{
    const detail=item.aweme?.detail;
    if (item.awemeId===id&&detail?.awemeId===id) return detail;
    if (item.awemeId===id&&typeof item.desc==='string'&&(item.video||Array.isArray(item.images))) return item;
  });
}

function xhsDetail(value,id) {
  return scan(value,item=>{
    const detail=item.noteDetailMap?.[id]?.note;
    if (detail&&(detail.noteId===id||detail.id===id)) return detail;
    if ((item.noteId===id||item.id===id)&&typeof item.desc==='string'&&(item.video||Array.isArray(item.imageList))) return item;
  });
}

function tags(description,explicit) {
  return [...new Set([...explicit,...[...description.matchAll(/#([\p{L}\p{N}_]+)/gu)].map(m=>m[1])].filter(Boolean))];
}

function fromDouyin(detail,kind) {
  if (detail.isPrivate===true||detail.pcNeedLogin===true) return {reason:'permission'};
  const video=detail.video||{};
  const description=string(detail.desc);
  const photoRows=list(detail.images);
  const images=photoRows.map(row=>urls([row?.downloadUrlList,row?.urlList])[0]).filter(Boolean);
  const play=urls([video.playAddr,...list(video.bitRateList).map(entry=>entry?.playAddr)]);
  return {
    kind:photoRows.length?'image':play.length||kind==='video'?'video':kind,
    title:string(detail.itemTitle)||string(detail.name)||description.split('\n')[0],
    caption:description,captionObserved:typeof detail.desc==='string',
    hashtags:tags(description,list(detail.textExtra).map(item=>string(item?.hashtagName))),
    duration:Number(video.duration||0)/1000,expectedImages:photoRows.length||undefined,
    images,videos:photoRows.length?[]:play,covers:urls([video.originCoverUrlList,video.coverUrlList,video.cover]),
    reason:photoRows.length&&!images.length?'unavailable':'',
  };
}

function fromXhs(detail,kind) {
  const video=detail.video||{};
  const description=string(detail.desc);
  const isVideo=detail.type==='video'||Boolean(video.media)||kind==='video';
  const photos=list(detail.imageList);
  const images=photos.map(photo=>urls([photo?.urlDefault,photo?.urlPre,...list(photo?.infoList).map(row=>row?.url)])[0]).filter(Boolean);
  const streams=video.media?.stream||{};
  const renditions=[...list(streams.h264),...list(streams.h265),...list(streams.av1)];
  return {
    kind:isVideo?'video':photos.length?'image':kind,
    title:string(detail.title),caption:description,captionObserved:typeof detail.desc==='string',
    hashtags:tags(description,list(detail.tagList).map(tag=>string(tag?.name))),
    duration:Number(video.consumer?.duration||0),
    videos:isVideo?urls(renditions.flatMap(row=>[row?.masterUrl,...list(row?.backupUrls)])):[],
    images:isVideo?[]:images,covers:isVideo?images.slice(0,1):[],
    expectedImages:isVideo?undefined:photos.length||undefined,
  };
}

export function parsePublicPost(html,post,finalUrl=post.view_url||post.url) {
  const {platform,external_id:id,kind}=post;
  if (!permalink(finalUrl,platform,id)) return {reason:'wrong_post'};
  for (const entry of scripts(html)) {
    const detail=platform==='douyin'?douyinDetail(entry.value,id):xhsDetail(entry.value,id);
    if (detail) return {...(platform==='douyin'?fromDouyin(detail,kind):fromXhs(detail,kind)),method:'embedded-post'};
    if (entry.format!=='schema') continue;
    const samePost=scan(entry.value,node=>permalink(node.url||node.mainEntityOfPage?.['@id'],platform,id)?node:null);
    if (samePost&&typeof samePost.articleBody==='string') {
      const types=[samePost['@type']].flat();
      const videos=types.includes('VideoObject')?urls([samePost.contentUrl]):[];
      const images=urls([samePost.image]);
      return {kind:videos.length?'video':types.includes('ImageGallery')?'image':kind,method:'public-schema',
        title:string(samePost.name)||string(samePost.headline),caption:samePost.articleBody,captionObserved:true,
        images,videos,covers:urls([samePost.thumbnailUrl]),
        expectedImages:types.includes('ImageGallery')?images.length:undefined};
    }
  }
  const meta=new Map();
  for (const [,attrs] of html.matchAll(/<meta\b([^>]*)>/gi)) {
    const a=attributes(attrs);
    if (a.property||a.name) meta.set(a.property||a.name,a.content);
  }
  const title=string(meta.get('og:title'));
  if (/安全限制|访问受限|验证|登录/.test(title)) return {reason:'permission'};
  const matches=permalink(meta.get('og:url'),platform,id);
  return matches?{kind,title,caption:meta.get('og:description')||'',captionObserved:false,
    covers:urls([meta.get('og:image')]),method:'preview-only'}:{reason:'unavailable'};
}

export async function resolvePublicPost(post,{fetcher=fetch}={}) {
  const id=post.external_id;
  const original=permalink(post.view_url,post.platform,id)||permalink(post.url,post.platform,id);
  if (!original) return {reason:'wrong_post'};
  try {
    const res=await fetcher(original.href,{redirect:'manual',signal:AbortSignal.timeout(9000),headers:{
      Accept:'text/html,application/xhtml+xml','Accept-Language':'zh-CN,zh;q=0.9',
    }});
    if (res.status>=300&&res.status<400) {
      const location=res.headers.get('location');
      await res.body?.cancel();
      const redirect=location?new URL(location,original):null;
      return {reason:redirect&&/\/(?:login|404|captcha|verify)/i.test(redirect.pathname)?'permission':'unavailable'};
    }
    if (!res.ok||!res.headers.get('content-type')?.includes('html')||!res.body) {
      await res.body?.cancel();
      return {reason:[401,403,429].includes(res.status)?'permission':'unavailable'};
    }
    const reader=res.body.getReader();
    const chunks=[];
    let bytes=0;
    for (;;) {
      const {done,value}=await reader.read();
      if (done) break;
      bytes+=value.length;
      if (bytes>3*1024*1024) {
        await reader.cancel();
        return {reason:'unavailable'};
      }
      chunks.push(value);
    }
    return parsePublicPost(Buffer.concat(chunks).toString('utf8'),post,original.href);
  } catch (error) {
    return {reason:error.name==='TimeoutError'?'timeout':'unavailable'};
  }
}
