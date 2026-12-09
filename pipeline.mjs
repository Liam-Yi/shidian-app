import { randomUUID } from 'node:crypto';
import { claimPost,isQueuedRevision,transaction } from './db.mjs';
import { isByteVC2Url,ServiceError,VideoInputError,writeAssetContent } from './vendors.mjs';
import { resolveMention } from './match.mjs';
import { convertArchivedVideo,prepareVideoFrames,transcribeArchivedVideo } from './speech.mjs';
import { recoverCachedDouyinVideo } from './okdata.mjs';

export function makeProcessor(db,vendors,{archive,transcribe,requireScreening=false,queuePoiFallback,canClaim=()=>true}={}) {
  const processorReady = Boolean(vendors?.qwen && vendors?.amap);
  const running={all:0,extract:0,match:0};
  const limits={all:1,extract:5,match:5};
  let timer,extractionBackoff=0,extractionStreak=0;

  function media(post) {
    const row=db.prepare("SELECT assets FROM browser_material WHERE post_id=? AND state='ready'").get(post.id);
    if (!row?.assets) throw new ServiceError('原帖素材未归档，请回收藏页重新同步。');
    const assets=JSON.parse(row.assets);
    const source={capturedAt:assets.capturedAt,coverage:assets.coverage};
    return {...assets,items:assets.items.filter(item=>item.file),
      ...(assets.resolutionSource==='okdata'?{}:
        assets.resolutionSource?{serverSource:source}:{browserSource:assets.browserSource||source})};
  }

  async function match(places,isCurrent) {
    const detections=[];
    for (const mention of places) {
      if (!isCurrent()) break;
      detections.push({mention,result:await resolveMention(mention,vendors.amap)});
    }
    return detections;
  }

  async function identify(post,isCurrent) {
    let assets=JSON.parse(post.assets);
    async function save(input) {
      if (!isCurrent()) return false;
      db.prepare('UPDATE posts SET assets=? WHERE id=?').run(JSON.stringify(input),post.id);
      await writeAssetContent(archive,post,input);
      return isCurrent();
    }
    async function useOtherEvidence() {
      const enriched=assets.transcript||!transcribe?assets:await transcribeArchivedVideo(archive,post,assets,transcribe);
      const items=enriched.items.filter(item=>item.kind!=='video');
      const sources=[enriched.transcript&&'口播或字幕',items.length&&'封面',
        (enriched.text||enriched.description||enriched.title||post.title)&&'原帖文字'].filter(Boolean);
      if (!sources.length) throw new VideoInputError();
      const input={...enriched,items,frames:[],analysisMedia:sources.join('、')};
      return await save(input)?vendors.qwen.extract(post,input):[];
    }

    const video=assets.items.find(item=>item.kind==='video');
    if (isByteVC2Url(post.platform,video?.urls?.[0])) {
      const alternative=await recoverCachedDouyinVideo(db,archive,post,assets);
      if (!isCurrent()) return [];
      if (!alternative) return useOtherEvidence();
      assets=await prepareVideoFrames(archive,post,{...alternative,analysisMedia:'兼容视频版本'},transcribe);
      if (!await save(assets)) return [];
    }

    let places;
    try { places=await vendors.qwen.extract(post,assets); }
    catch (error) {
      if (!(error instanceof VideoInputError)||!isCurrent()) throw error;
      const converted=await convertArchivedVideo(archive,post,assets,transcribe);
      if (!isCurrent()) return [];
      if (!converted) return useOtherEvidence();
      assets={...converted,analysisMedia:'H.264 转码视频'};
      if (!await save(assets)) return [];
      try { places=await vendors.qwen.extract(post,assets); }
      catch (retryError) {
        if (!(retryError instanceof VideoInputError)||!isCurrent()) throw retryError;
        return useOtherEvidence();
      }
    }
    if (!isCurrent()||places.length||assets.kind!=='video'||assets.transcript||assets.speech||!transcribe) return places;

    const enriched=await transcribeArchivedVideo(archive,post,assets,transcribe);
    return await save(enriched)&&enriched.transcript?vendors.qwen.extract(post,enriched):places;
  }

  async function work(post,lane) {
    const isCurrent=()=>isQueuedRevision(db,post);
    if (post.stage === 'media') {
      const assets = media(post);
      db.prepare("UPDATE posts SET assets=?,stage='extract',attempts=0,error=null WHERE id=?")
        .run(JSON.stringify(assets),post.id);
      post = { ...post, stage:'extract', assets:JSON.stringify(assets), attempts:0 };
    }
    if (post.stage === 'extract') {
      const places=await identify(post,isCurrent);
      if (!isCurrent()) return;
      db.prepare("UPDATE posts SET extraction=?,stage='match',attempts=0,error=null,lease=CASE WHEN ? THEN 0 ELSE lease END WHERE id=?")
        .run(JSON.stringify(places),Number(lane==='extract'),post.id);
      if (lane==='extract') return;
      post = { ...post, stage:'match', extraction:JSON.stringify(places), attempts:0 };
    }
    const detections=await match(JSON.parse(post.extraction),isCurrent);
    transaction(db, () => {
      if (!isCurrent()) return;
      const insert = db.prepare(`INSERT OR IGNORE INTO sightings
        (id,post_id,source_name,signals,state,selected,options,agent_pending) VALUES (?,?,?,?,?,?,?,?)`);
      for (const { mention, result } of detections) insert.run(randomUUID(),post.id,mention.name,JSON.stringify(mention),
        result.state,result.selected ? JSON.stringify(result.selected) : null,JSON.stringify(result.options),
        Number(Boolean(queuePoiFallback)&&result.state==='unmatched'));
      db.prepare("UPDATE posts SET state='done',stage='done',error=null,attempts=0,lease=0,updated=? WHERE id=?")
        .run(Date.now(),post.id);
    });
    if (detections.some(({result})=>result.state==='unmatched')) queuePoiFallback?.();
  }

  async function tick(lane='all') {
    if (requireScreening&&lane==='all') return await tick('match')||await tick('extract');
    if (!canClaim()||!processorReady||running[lane]>=limits[lane]||(lane==='extract'&&Date.now()<extractionBackoff)) return false;
    const post = claimPost(db,requireScreening,lane);
    if (!post) return false;
    running[lane]++;
    const heartbeat=setInterval(()=>db.prepare("UPDATE posts SET lease=? WHERE id=? AND revision=? AND state='queued'")
      .run(Date.now()+10*60_000,post.id,post.revision),30000);
    heartbeat.unref();
    try {
      await work(post,lane);
      if (lane==='extract'&&limits.extract<5&&++extractionStreak>=8) {
        limits.extract++;
        extractionStreak=0;
      }
    }
    catch (error) {
      if (!isQueuedRevision(db,post)) return true;
      const now = Date.now();
      if (lane==='extract'&&error.status===429) {
        limits.extract=Math.max(1,Math.floor(limits.extract/2));
        extractionBackoff=now+15_000;
        extractionStreak=0;
      }
      const attempts = db.prepare('SELECT attempts FROM posts WHERE id=?').get(post.id).attempts + 1;
      const retry = Boolean(error.retry || error.name === 'TimeoutError' || error instanceof TypeError) && attempts < 4;
      const message = error instanceof ServiceError ? error.message : '后台暂时无法完成分析，稍后重试。';
      const next = now + Math.min(20,2**attempts)*60000;
      db.prepare('UPDATE posts SET state=?,error=?,attempts=?,available=?,lease=0,updated=? WHERE id=?')
        .run(retry ? 'queued' : 'failed', message, attempts, next, now, post.id);
    } finally {
      clearInterval(heartbeat);
      running[lane]--;
      if (timer&&requireScreening) kick();
    }
    return true;
  }
  const kick = () => {
    for (const lane of requireScreening?['match','extract']:['all']) {
      for (let slot=running[lane];slot<limits[lane];slot++) tick(lane).catch(error=>console.error('Queue error',error.name));
    }
  };
  return { ready:processorReady, tick, kick,busy:()=>Object.values(running).some(Boolean),
    start() { if (processorReady && !timer) { timer = setInterval(kick, 2000); timer.unref(); kick(); } },
    stop() { clearInterval(timer); timer = undefined; },
  };
}
