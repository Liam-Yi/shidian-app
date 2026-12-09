import { randomUUID } from 'node:crypto';
import { hashSecret, transaction } from './db.mjs';
import { archiveAssets, isByteVC2Url, mediaUrl, ServiceError } from './vendors.mjs';

const prices={
  'douyin.videos.get':2000,'douyin.videos.media.get':2000,
  'xiaohongshu.notes.get':35000,'xiaohongshu.videos.get':43000,'xiaohongshu.videos.media.get':43000,
};
const day=86_400_000;
const minute=60_000;
const settlementSpacing=10_000;
const xhsVideoDetail='xiaohongshu.videos.get';
const xhsNoteDetail='xiaohongshu.notes.get';
const xhsVideoMedia='xiaohongshu.videos.media.get';
const asText=result=>result?.content?.filter(item=>item.type==='text').map(item=>item.text).join('\n') || '';

function retryDelay(advice) {
  const duration=advice.match(/\b(?:after|wait)\s+(\d+(?:\.\d+)?|a|one)\s*(seconds?|minutes?|hours?)\b/i);
  if (!duration) return 0;
  const amount=Number(duration[1])||1;
  return amount*(/^hour/i.test(duration[2])?60*minute:/^minute/i.test(duration[2])?minute:1000);
}

function providerError(code,options) {
  const message=code==='fetch_failed'?'Okdata 返回平台侧取材失败。':
    code==='settlement_unknown'?'Okdata 扣费结果待确认。':
    code==='rate_limited'?'Okdata 暂时限流。':'Okdata 暂未能完成这次取材。';
  return Object.assign(new ServiceError(message,{retry:options.retry,status:options.status}),{providerCode:code,...options});
}

export function okdataClient(key,fetcher=fetch) {
  let session,initializing,sequence=0,protocol='2025-03-26';
  async function rpc(method,params,notification=false) {
    const id=++sequence;
    const paid=params?.name==='call';
    let response;
    try { response=await fetcher('https://api.okdata.online/mcp',{
      method:'POST',redirect:'error',signal:AbortSignal.timeout(paid?90_000:10_000),
      headers:{Authorization:'Bearer '+key,'Content-Type':'application/json',Accept:'application/json, text/event-stream',
        'MCP-Protocol-Version':protocol,...(session ? {'MCP-Session-Id':session} : {})},
      body:JSON.stringify({jsonrpc:'2.0',...(notification?{}:{id}),method,params}),
    }); } catch {
      throw providerError('transport_error',{retry:true,uncertain:paid,billed:paid?null:0});
    }
    if (!response.ok) {
      const lostSession=response.status===404&&Boolean(session);
      if (lostSession) { session=undefined;initializing=undefined; }
      const temporary=lostSession||response.status>=500||response.status===429;
      const uncertain=paid&&(lostSession||response.status>=500);
      const retryAfter=response.headers.get('Retry-After')||'';
      const delay=/^\d+$/.test(retryAfter)?Number(retryAfter)*1000:Date.parse(retryAfter)-Date.now();
      throw providerError(response.status===429?'rate_limited':'http_'+response.status,{
        retry:temporary,uncertain,billed:uncertain?null:0,status:response.status,retryDelayMs:delay>0?delay:undefined,
      });
    }
    session=response.headers.get('mcp-session-id')||session;
    if (notification||response.status===202) return null;
    if (response.headers.get('content-type')?.includes('text/event-stream')) {
      for (const line of (await response.text()).split(/\r?\n/)) {
        if (!line.startsWith('data:')) continue;
        const packet=JSON.parse(line.slice(5));
        if (packet.id===id) return packet.result;
      }
      return null;
    }
    return (await response.json()).result;
  }
  async function tool(name,args) {
    initializing ??= (async()=>{
      const status=await rpc('initialize',{protocolVersion:protocol,capabilities:{},clientInfo:{name:'shidian-web',version:'0.1.0'}});
      protocol=status.protocolVersion||protocol;
      await rpc('notifications/initialized',{},true);
    })().catch(error=>{initializing=undefined;throw error;});
    await initializing;
    return rpc('tools/call',{name,arguments:args});
  }
  return {
    async degraded() {
      const status=asText(await tool('account',{what:'status'}));
      const entries=status.split('\n').filter(line=>/^(Degraded now|Paused now)/i.test(line));
      return new Set(entries.flatMap(line=>line.slice(line.indexOf(':')+1).match(/\b[a-z][a-z_]*(?:\.[a-z][a-z_]+){2,}\b/g)||[]));
    },
    async receipt(requestId) {
      const reply=await tool('account',{what:'receipt',request_id:requestId});
      if (reply?.isError) return null;
      const receipt=asText(reply);
      const summary=receipt.match(/^Receipt for [a-z\d-]+: ([a-z._]+), ([a-z_]+), charged \$([\d.]+)/im);
      if (!summary) return null;
      return {capability:summary[1],state:summary[2],billed:Math.round(Number(summary[3])*1e6),
        code:receipt.match(/^Error: ([a-z\d_]+)/im)?.[1]};
    },
    async request(capability,args,max,idempotencyKey,view='full') {
      let result;
      try { result=await tool('call',{capability,...args,view,max_price:(max/1e6).toFixed(6),idempotency_key:idempotencyKey}); }
      catch (error) {
        if (error instanceof ServiceError) throw error;
        throw providerError('invalid_response',{retry:true,uncertain:true,billed:null});
      }
      if (!result) throw providerError('missing_result',{retry:true,uncertain:true,billed:null});
      const text=asText(result);
      const amount=text.match(/Charged:?\s*\$([\d.]+)/i)?.[1] ?? result.structuredContent?.billing?.charged_usd;
      const billed=amount===undefined||!Number.isFinite(Number(amount))?null:Math.round(Number(amount)*1e6);
      const requestId=text.match(/(?:Result|Request) ID:?\s+([a-z\d-]+)/i)?.[1];
      if (result.isError) {
        const code=text.match(/^Error ([a-z\d_]+):/im)?.[1]||'provider_error';
        const uncertain=code==='settlement_unknown'||(billed===null&&!/Charged:\s*no\b/i.test(text));
        const advice=text.match(/^Retry:\s*(.*)$/im)?.[1]||'';
        const retry=uncertain||(!/^(?:no\b|only after)/i.test(advice)&&/^(?:yes|true|after\b)|wait|try again later|backoff/i.test(advice));
        throw providerError(code,{retry,uncertain,requestId,billed:uncertain?null:billed??0,
          retryDelayMs:retryDelay(advice)||undefined,retryLimit:/stop after two failures/i.test(advice)?2:undefined});
      }
      let payload=result.structuredContent?.data;
      if (!payload) for (const line of text.split(/\r?\n/)) {
        if (!/^\s*[\[{]/.test(line)) continue;
        try { payload=JSON.parse(line);break; } catch { /* try the next line */ }
      }
      if (!payload) throw providerError('missing_payload',{retry:true,uncertain:true,billed:null,requestId});
      let providerFinishedAt;
      if (requestId) {
        try {
          const receipt=asText(await tool('account',{what:'receipt',request_id:requestId}));
          providerFinishedAt=receipt.match(/finished (\d{4}-[\w:.+-]+)/)?.[1];
        } catch { /* the original result is still usable */ }
      }
      return {payload:Array.isArray(payload)?payload[0]:payload,billed,requestId,
        meta:{fetched_at:result.structuredContent?.meta?.fetched_at??null,
          provider_finished_at:providerFinishedAt??null,received_at:new Date().toISOString()}};
    },
  };
}

function reserve(db,postId,operation,maximum,limit) {
  const now=Date.now();
  const start=Math.floor(now/day)*day;
  return transaction(db,()=>{
    const existing=db.prepare('SELECT * FROM paid_calls WHERE post_id=? AND operation=?').get(postId,operation);
    if (existing?.payload) return existing;
    if (existing?.outcome==='reserved') {
      if (now-existing.created>=day-60_000) throw new ServiceError('备用取材的上次扣费仍待核对。');
      return existing;
    }
    const spending=db.prepare(`SELECT coalesce(sum(CASE WHEN outcome='reserved' THEN reserved ELSE coalesce(billed,reserved) END),0) AS total
      FROM paid_calls WHERE created>=? OR outcome='reserved'`).get(start).total;
    if (maximum>limit) throw new ServiceError('备用取材的单次费用超出日预算。');
    if (spending+maximum>limit) throw Object.assign(new ServiceError('今天的备用取材额度已用完。',{retry:true}),
      {retryAt:start+day+1000});
    return db.prepare(`INSERT INTO paid_calls (post_id,operation,uuid,reserved,created,outcome)
      VALUES (?,?,?,?,?,'reserved') ON CONFLICT(post_id,operation) DO UPDATE SET uuid=excluded.uuid,reserved=excluded.reserved,
      created=excluded.created,outcome='reserved',billed=null,payload=null RETURNING *`)
      .get(postId,operation,randomUUID(),maximum,now);
  });
}

const links=values=>[...new Set(values.map(mediaUrl).filter(Boolean))];
const list=value=>Array.isArray(value)?value:[];
const text=value=>typeof value==='string'?value.trim().slice(0,18000):'';
function videoLinks(files,platform) {
  const rank=file=>{
    const codec=file.codec||file.quality||'';
    if (/bytevc2|bvc2/i.test(codec)||isByteVC2Url(platform,file.url)) return 3;
    if (/265|hevc|bytevc1/i.test(codec)) return 2;
    return /264|avc1/i.test(codec)?0:1;
  };
  return list(files).filter(file=>file.kind==='video').sort((a,b)=>
    rank(a)-rank(b)||(a.size_bytes||0)-(b.size_bytes||0)).flatMap(file=>[file.url,...list(file.backup_urls)]);
}

export async function recoverCachedDouyinVideo(db,archive,post,assets) {
  if (post.platform!=='douyin') return null;
  const row=db.prepare(`SELECT payload FROM paid_calls WHERE post_id=? AND outcome='settled'
    AND operation IN ('douyin.videos.media.get','douyin.videos.media.get:full') AND payload IS NOT NULL
    ORDER BY created DESC LIMIT 1`).get(post.id);
  if (!row) return null;
  const prior=assets.items.find(item=>item.kind==='video');
  const media=JSON.parse(row.payload).payload;
  const urls=links(videoLinks(media?.files,post.platform)).filter(url=>
    !isByteVC2Url(post.platform,url)&&!prior?.urls?.includes(url));
  if (!urls.length) return null;
  const replacement=await archiveAssets(archive,post,{...assets,frames:[],items:[{kind:'video',urls},
    ...assets.items.filter(item=>item.kind!=='video')]},{prefix:'compatible-'});
  return replacement.items[0].file?replacement:null;
}
function image(file) {
  const urls=typeof file==='string'?[file]:[file?.url,file?.original_url,file?.url_default,...list(file?.backup_urls)];
  return {kind:'image',role:'gallery',urls:links(urls.map(url=>
    typeof url==='string'?url.replace(/^http:\/\//i,'https://'):url))};
}
function includedCaptions(detail) {
  const raw=detail?.ext?.subtitles||detail?.subtitles||detail?.video?.subtitles;
  if (typeof raw==='string'&&!/^https?:\/\//i.test(raw)) return raw.trim().slice(0,24000);
  if (!Array.isArray(raw)) return '';
  return raw.map(line=>typeof line==='string'?line:line?.text).filter(text=>typeof text==='string'&&!/^https?:\/\//i.test(text))
    .join('\n').trim().slice(0,24000);
}

export function okdataBackup(db,config,client,archive=archiveAssets) {
  if (!client||!config.dailyBudget) return null;
  const cooldowns=new Map();
  const settlements=new Map();
  let statusPromise,statusExpires=0;
  async function statusBlocks(capability) {
    if (!client.degraded||![xhsVideoDetail,xhsVideoMedia].includes(capability)) return false;
    if (Date.now()>=statusExpires) {
      statusExpires=Date.now()+2*minute;
      statusPromise=client.degraded().catch(()=>new Set());
    }
    return (await statusPromise).has(capability);
  }

  return async (post,local,isCurrent=()=>true,{cacheOnly=false}={})=>{
    const receipts=[];
    const args=post.platform==='xiaohongshu'&&post.view_url?{url:post.view_url}:{id:post.external_id};
    async function call(capability) {
      if (!isCurrent()) throw new ServiceError('这批处理任务已删除。');
      const maximum=prices[capability];
      const previousOperation=capability+(args.url?':'+hashSecret(args.url).slice(0,20):'');
      const previous=db.prepare('SELECT outcome,payload FROM paid_calls WHERE post_id=? AND operation=?')
        .get(post.id,previousOperation);
      const reusePrevious=previous?.outcome==='reserved'||Boolean(previous?.payload);
      const operation=reusePrevious?previousOperation:previousOperation+':full';
      const view=reusePrevious&&capability!=='xiaohongshu.videos.get'?'standard':'full';
      const existing=db.prepare('SELECT * FROM paid_calls WHERE post_id=? AND operation=?').get(post.id,operation);
      if (cacheOnly&&!existing?.payload) throw new ServiceError('这条素材没有可复用的 Okdata 回执。');
      let result=existing?.payload?JSON.parse(existing.payload):null;
      if (!result) {
        const last=existing?.last_error?JSON.parse(existing.last_error):null;
        const unsettled=existing?.outcome==='reserved';
        if (last?.retryLimit&&last.count>=last.retryLimit) {
          throw providerError(last.code,{retry:false,requestId:last.requestId,canUseAlternate:!unsettled&&existing.billed===0});
        }
        const degraded=await statusBlocks(capability);
        const gate=cooldowns.get(capability);
        const now=Date.now();
        let settlement;
        if (unsettled) {
          if (!settlements.has(capability)) settlements.set(capability,{active:false,nextAt:0});
          settlement=settlements.get(capability);
        }
        const sharedRetry=settlement
          ? Math.max(settlement.nextAt,settlement.active?now+settlementSpacing:0,gate?.probing?now+settlementSpacing:0,
            gate?.code==='rate_limited'?gate.until:0)
          : Math.max(degraded?statusExpires:0,gate?.until||0,gate?.probing?now+minute:0);
        const retryAt=Math.max(sharedRetry,last?.retryAt||0);
        if (retryAt>now) {
          throw providerError(gate?.code||'provider_wait',{
            retry:true,retryReason:unsettled?'okdata_settlement':'okdata_backoff',retryAt,
            canUseAlternate:!unsettled,
          });
        }
        if (!isCurrent()) throw new ServiceError('这批处理任务已删除。');
        const request=reserve(db,post.id,operation,maximum,config.dailyBudget);
        if (settlement) settlement.active=true;
        else if (gate) gate.probing=true;
        let nextSettlement=settlementSpacing;
        try {
          if (settlement&&last?.requestId&&client.receipt) {
            const receipt=await client.receipt(last.requestId).catch(()=>null);
            if (receipt?.capability===capability&&receipt.state==='released'&&receipt.billed===0&&receipt.code==='fetch_failed') {
              throw providerError('fetch_failed',{billed:0,uncertain:false,retry:true,requestId:last.requestId,retryLimit:2});
            }
          }
          if (!isCurrent()) throw new ServiceError('这批处理任务已删除。');
          result=request.payload?JSON.parse(request.payload):await client.request(capability,args,maximum,request.uuid,view);
          if (!settlement&&(!gate||cooldowns.get(capability)===gate)) cooldowns.delete(capability);
        }
        catch (error) {
          const code=error.providerCode||'transport_error';
          const attempts=last?.code===code?last.count+1:1;
          if (settlement&&error.billed===0&&(code!=='fetch_failed'||!error.requestId)) {
            // A rejection of this replay does not confirm the original receipt.
            error.uncertain=true;
            error.billed=null;
          }
          const retryable=error.retry;
          let nextRetry;
          if (error.retry&&error.providerCode) {
            const failures=Math.min((settlement?(last?.count||0):(cooldowns.get(capability)?.failures||0))+1,4);
            nextRetry=Date.now()+Math.max(minute*2**(failures-1),error.retryDelayMs||0);
            if (!settlement||code==='rate_limited') cooldowns.set(capability,{code,failures,until:nextRetry,probing:false});
            if (settlement&&(code==='rate_limited'||code.startsWith('http_')||code==='transport_error')) {
              nextSettlement=Math.max(minute,error.retryDelayMs||0);
            }
            if (error.retryLimit&&attempts>=error.retryLimit) error.retry=false;
            else Object.assign(error,{retryAt:nextRetry,retryReason:error.uncertain?'okdata_settlement':'okdata_backoff'});
          }
          const requestId=settlement&&error.uncertain?last?.requestId||error.requestId:error.requestId;
          const failure=JSON.stringify({code,count:attempts,requestId,retryLimit:error.retryLimit,retryAt:nextRetry});
          if (!error.uncertain&&error.billed!=null) {
            db.prepare('UPDATE paid_calls SET outcome=?,billed=?,payload=?,last_error=? WHERE uuid=?').run(
              error.billed?'settled':'released',error.billed,
              retryable&&!error.billed?null:JSON.stringify({error:error.message}),failure,request.uuid);
          } else db.prepare('UPDATE paid_calls SET last_error=? WHERE uuid=?').run(failure,request.uuid);
          if (!(error instanceof ServiceError)) throw new ServiceError('备用取材暂未响应。',{retry:true});
          if (code==='fetch_failed'&&!error.uncertain&&error.billed===0) error.canUseAlternate=true;
          throw error;
        } finally {
          if (settlement) {
            settlement.active=false;
            settlement.nextAt=Date.now()+nextSettlement;
          } else if (gate) gate.probing=false;
        }
        db.prepare("UPDATE paid_calls SET outcome='settled',billed=?,payload=?,last_error=NULL WHERE uuid=?")
          .run(result.billed??maximum,JSON.stringify(result),request.uuid);
      }
      if (result.error) throw new ServiceError(result.error);
      receipts.push({capability,source:'Okdata',chargedUsd:result.billed==null?null:result.billed/1e6,
        requestId:result.requestId,meta:result.meta});
      return result.payload;
    }

    const hasMedia=local.coverage.mediaComplete;
    const hasVideo=local.coverage.videoFile;
    let video=local.kind==='video';
    let detail,media;
    let mediaError;
    const hasCaption=()=>Boolean(text(detail?.text)||text(detail?.description)||text(detail?.ext?.description)||includedCaptions(detail));
    async function xhsMedia() {
      try { return await call(xhsVideoMedia); }
      catch (error) {
        if (!hasCaption()&&!hasVideo) throw error;
        mediaError=error.message;
        return null;
      }
    }
    if (post.platform==='douyin') {
      detail=await call('douyin.videos.get');
      video||=detail?.type==='video';
      const photoCount=list(detail?.images).map(image).filter(item=>item.urls.length).length;
      if (!hasMedia&&(video||photoCount<Math.max(1,local.expectedImages||0))) {
        media=await call('douyin.videos.media.get');
      }
    } else {
      let usingNoteFallback=false;
      if (video) {
        try { detail=await call(xhsVideoDetail); }
        catch (error) {
          if (!error.canUseAlternate||cacheOnly) throw error;
          usingNoteFallback=true;
          detail=await call(xhsNoteDetail);
        }
      } else detail=await call(xhsNoteDetail);
      if (!video&&detail?.type==='video'&&!hasVideo) {
        video=true;
        try { detail=await call(xhsVideoDetail); }
        catch (error) {
          if (!hasCaption()) throw error;
          usingNoteFallback=true;
          mediaError=error.message;
        }
      }
      if ((video||detail?.type==='video')&&!hasVideo&&!mediaUrl(detail?.ext?.video_url)&&!mediaUrl(detail?.video_url)) {
        if (usingNoteFallback&&hasCaption()) mediaError||='Okdata 视频接口暂不可用，已取得原帖正文。';
        else media=await xhsMedia();
      }
    }
    video ||= detail?.type==='video'||media?.type==='video';
    const files=list(media?.files);
    const sources=links([...videoLinks(files,post.platform),detail?.ext?.video_url,detail?.video_url]);
    const photos=(files.some(file=>file.kind==='image')?files.filter(file=>file.kind==='image'):list(detail?.images))
      .map(image).filter(item=>item.urls.length).slice(0,30);
    const images=[...new Map(photos.map(item=>[item.urls[0],item])).values()];
    const fallbackVideo=sources.length?{kind:'video',urls:sources}:null;
    const coverUrls=links([media?.cover_url,detail?.cover_url,detail?.ext?.cover_url,...images.flatMap(item=>item.urls)]);
    const ownCover=local.items.find(item=>item.role==='cover'&&item.file);
    const cover=ownCover||(coverUrls.length?{kind:'image',role:'cover',urls:coverUrls}:null);
    const primaryVideo=local.items.find(item=>item.kind==='video'&&item.file)||fallbackVideo;
    const items=video?[primaryVideo,cover].filter(Boolean):
      images.length>local.coverage.galleryFiles?images:local.items;
    const providerText=text(detail?.text)||text(detail?.description)||text(detail?.ext?.description);
    const description=text(detail?.description)||text(detail?.ext?.description)||text(media?.description)||local.description||'';
    const subtitles=video&&!local.transcript?includedCaptions(detail):'';
    const assets={
      ...local,kind:video?'video':local.kind==='unknown'&&images.length?'image':local.kind,
      title:text(detail?.title)||text(media?.title)||local.title||post.title,
      text:!local.captionObserved||providerText.length>=local.text.length?providerText||local.text:local.text,
      description,
      captionObserved:local.captionObserved||[detail?.text,detail?.description,detail?.ext?.description]
        .some(value=>typeof value==='string'),
      hashtags:[...new Set([...local.hashtags,...list(detail?.hashtags)
        .map(tag=>typeof tag==='string'?tag:tag?.name).filter(Boolean)])],
      duration:local.duration||Number(media?.duration_seconds||detail?.ext?.duration)||0,
      transcript:local.transcript||subtitles,
      ...(subtitles&&{speech:{state:'ready',source:'platform-captions-via-okdata'}}),
      expectedImages:video?null:Math.max(local.expectedImages||0,images.length)||null,
      items,receipts,...(mediaError&&{backupError:mediaError}),
      ...(local.resolutionSource?{}:{browserSource:{capturedAt:local.capturedAt,coverage:local.coverage}}),
    };
    if (!isCurrent()) return local;
    let stored=await archive(config.archive,post,assets,{prefix:'backup-'});
    if (post.platform==='xiaohongshu'&&video&&!media&&!hasVideo&&sources.length&&isCurrent()&&
        !stored.items.some(item=>item.kind==='video'&&item.file)) {
      media=await xhsMedia();
      const urls=links(videoLinks(media?.files,post.platform)).filter(url=>!sources.includes(url));
      if (urls.length&&isCurrent()) {
        stored=await archive(config.archive,post,{...stored,items:[{kind:'video',urls},...stored.items.filter(item=>item.role==='cover')]},
          {prefix:'backup-alternate-'});
      }
    }
    const nativeItems=local.items.filter(item=>item.file);
    const verified=stored.items.filter(item=>item.file);
    const keepNative=video?!verified.some(item=>item.kind==='video')&&nativeItems.some(item=>item.kind==='video'):
      verified.filter(item=>item.role==='gallery').length<local.coverage.galleryFiles;
    return {...stored,...(mediaError&&{backupError:mediaError}),items:keepNative?nativeItems:stored.items};
  };
}
