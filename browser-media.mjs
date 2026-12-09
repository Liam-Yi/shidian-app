import { randomUUID } from 'node:crypto';
import { archiveAssets,mediaUrl,writeAssetContent } from './vendors.mjs';
import { isQueuedRevision,transaction } from './db.mjs';
import { prepareVideoFrames } from './speech.mjs';

const waitWindow = 12 * 60 * 60_000;
const text = (input,limit) => typeof input === 'string' ? input.trim().slice(0,limit) : '';
const values = (input,limit) => Array.isArray(input)?input.slice(0,limit):[];
const links = (input,limit) => [...new Set(values(input,limit).map(mediaUrl).filter(Boolean))];

export function scheduleBrowserCapture(db,userId,batchId) {
  const now=Date.now();
  return db.prepare(`
    INSERT INTO browser_material(post_id,state,deadline,updated)
    SELECT p.id,'pending',?,? FROM posts p JOIN batch_posts bp ON bp.post_id=p.id JOIN batches b ON b.id=bp.batch_id
      WHERE p.user_id=? AND b.id=? AND b.deleted_at IS NULL AND p.state='queued' AND p.stage='media' AND p.lease=0
    ON CONFLICT(post_id) DO UPDATE SET state='pending',deadline=excluded.deadline,updated=excluded.updated,
      snapshot=null,assets=null,lease=0,claim_id=NULL
    WHERE browser_material.state IN ('unavailable','partial') OR (browser_material.state='pending' AND browser_material.deadline<=excluded.updated)
  `).run(now+waitWindow,now,userId,batchId).changes;
}

export function scheduleServerResolution(db,userId,batchId,resolver='server') {
  const now=Date.now();
  return db.prepare(`
    INSERT INTO browser_material(post_id,state,deadline,updated,snapshot)
    SELECT p.id,'received',?,?,? FROM posts p JOIN batch_posts bp ON bp.post_id=p.id JOIN batches b ON b.id=bp.batch_id
    WHERE p.user_id=? AND b.id=? AND b.deleted_at IS NULL AND p.state='queued' AND p.stage='media' AND p.lease<=?
      AND (?='server' OR (b.screening_state='ready' AND p.screening IN ('keep','uncertain')))
    ON CONFLICT(post_id) DO UPDATE SET state='received',deadline=excluded.deadline,updated=excluded.updated,
      snapshot=excluded.snapshot,assets=null,lease=0,claim_id=NULL
    WHERE (browser_material.state IN ('pending','partial','unavailable') AND browser_material.lease<=excluded.updated)
      OR (?='okdata' AND browser_material.state IN ('pending','received')
        AND coalesce(json_extract(browser_material.snapshot,'$.resolver'),'')<>'okdata')
  `).run(now+waitWindow,now,JSON.stringify({resolver}),userId,batchId,now,resolver,resolver).changes;
}

export function browserJobs(db,userId,batchId) {
  return db.prepare(`
    SELECT p.external_id AS id,p.platform,p.url,p.view_url AS viewUrl,p.kind
    FROM posts p JOIN browser_material m ON m.post_id=p.id JOIN batch_posts bp ON bp.post_id=p.id JOIN batches b ON b.id=bp.batch_id
    WHERE p.user_id=? AND b.id=? AND b.deleted_at IS NULL AND m.state='pending' AND m.deadline>? AND p.stage='media' AND p.state='queued'
    ORDER BY p.updated,p.rowid
  `).all(userId,batchId,Date.now());
}

export function browserSnapshot(value,post) {
  const input=value && typeof value === 'object' ? value : {};
  const videos=links(input.videos,7), images=links(input.images,30), covers=links(input.covers,3);
  const kind=post.kind==='video'||input.kind==='video'||videos.length?'video':post.kind==='image'||input.kind==='image'?'image':'unknown';
  const expectedImages=Number.isInteger(input.expectedImages) && input.expectedImages>=1 && input.expectedImages<=30 ? input.expectedImages : null;
  const reason = ['wrong_post','opaque_video','unavailable','tab_closed','timeout','permission'].includes(input.reason) ? input.reason : '';
  const caption=text(input.caption,18000);
  const captionObserved=Boolean(input.captionObserved);
  return {
    title:text(input.title,450),text:caption,captionObserved,kind,expectedImages,reason,
    transcript:text(input.transcript,24000),
    hashtags:[...new Set(values(input.hashtags,80).map(tag=>text(tag,80)).filter(Boolean))],
    duration:Number.isFinite(input.duration)&&input.duration>0 ? Math.min(3600,input.duration) : 0,
    capturedAt:new Date().toISOString(),
    items:[
      ...(videos.length?[{kind:'video',urls:videos}]:[]),
      ...images.map(url=>({kind:'image',role:'gallery',urls:[url]})),
      ...covers.filter(url=>!images.includes(url)).slice(0,1).map(url=>({kind:'image',role:'cover',urls:[url]})),
    ],
  };
}

export function acceptBrowserCapture(db,userId,batchId,platform,id,snapshot,backupEnabled=false) {
  return transaction(db,()=>{
    const post=db.prepare(`
      SELECT p.*,m.state AS capture_state
      FROM posts p JOIN browser_material m ON m.post_id=p.id JOIN batch_posts b ON b.post_id=p.id
      WHERE p.user_id=? AND p.platform=? AND p.external_id=? AND b.batch_id=?
        AND EXISTS (SELECT 1 FROM batch_posts active JOIN batches task ON task.id=active.batch_id
          WHERE active.post_id=p.id AND task.deleted_at IS NULL)
    `).get(userId,platform,id,batchId);
    if (!post) return null;
    if (post.capture_state!=='pending') return post.capture_state;
    if (post.state!=='queued'||post.stage!=='media'||post.lease>Date.now()) return 'skipped';
    const material=browserSnapshot(snapshot?.reason==='wrong_post'?{reason:'wrong_post'}:snapshot,post);
    const state=backupEnabled||material.text||material.title||material.hashtags.length||material.items.length?'received':'unavailable';
    db.prepare('UPDATE browser_material SET state=?,snapshot=?,updated=?,lease=0 WHERE post_id=?')
      .run(state,JSON.stringify(material),Date.now(),post.id);
    return state;
  });
}

export function classifyBrowserAssets(assets) {
  const galleryFiles=assets.items.filter(item=>item.kind==='image'&&item.role==='gallery'&&item.file).length;
  const videoFile=assets.items.some(item=>item.kind==='video'&&item.file);
  const coverFile=assets.items.some(item=>item.role==='cover'&&item.file);
  const galleryComplete=Boolean(assets.expectedImages && galleryFiles>=assets.expectedImages);
  const mediaComplete=assets.kind==='video'?videoFile:assets.kind==='image'&&galleryComplete;
  const usable=Boolean(assets.captionObserved && mediaComplete);
  return { usable,videoFile,coverFile,galleryFiles,galleryComplete,mediaComplete,speechText:Boolean(assets.transcript),
    hasSomething:Boolean(assets.text||assets.title||assets.hashtags.length||assets.items.some(item=>item.file)) };
}

export function browserArchiveWorker(db,config,{ archive=archiveAssets,transcribe,backup,resolveOriginal,onSettled=()=>{},canClaim=()=>true }={}) {
  const okdataMode=config.sourceMode==='okdata';
  const slots=okdataMode?5:1;
  let active=0;
  let previousPlatform='';
  let timer;
  async function tick() {
    if (!canClaim()||config.paused||active>=slots||(okdataMode&&!backup)) return false;
    const now=Date.now();
    const claim=randomUUID();
    const row=transaction(db,()=>
      db.prepare(`
        UPDATE browser_material SET lease=?,claim_id=? WHERE post_id=(
          SELECT m.post_id FROM browser_material m JOIN posts p ON p.id=m.post_id
          WHERE m.state='received' AND m.lease<=? AND p.stage='media' AND p.state='queued'
            AND (NOT ? OR (json_extract(m.snapshot,'$.resolver')='okdata' AND p.screening IN ('keep','uncertain')
              AND EXISTS (SELECT 1 FROM batch_posts bp JOIN batches b ON b.id=bp.batch_id
                WHERE bp.post_id=p.id AND b.deleted_at IS NULL AND b.screening_state='ready')))
          ORDER BY (? AND p.platform=?),m.updated,m.post_id LIMIT 1
        ) RETURNING post_id,snapshot
      `).get(now+18*60_000,claim,now,Number(okdataMode),Number(okdataMode),previousPlatform));
    if (!row) return false;
    const post=db.prepare('SELECT id,platform,url,view_url,external_id,title,kind,revision FROM posts WHERE id=?').get(row.post_id);
    active++;
    previousPlatform=post.platform;
    const isCurrent=()=>isQueuedRevision(db,post)&&Boolean(db.prepare('SELECT 1 FROM browser_material WHERE post_id=? AND claim_id=?').get(post.id,claim));
    const heartbeat=setInterval(()=>db.prepare('UPDATE browser_material SET lease=? WHERE post_id=? AND claim_id=?')
      .run(Date.now()+18*60_000,post.id,claim),30_000);
    heartbeat.unref();
    try {
      const seed=JSON.parse(row.snapshot);
      let snapshot=seed;
      if (seed.resolver==='server') {
        const source=await resolveOriginal(post);
        if (!isCurrent()) return true;
        snapshot={...browserSnapshot(source,post),resolutionSource:source.method||'server',resolutionReason:source.reason||''};
      }
      const direct=seed.resolver==='okdata';
      const browser=direct ? {...browserSnapshot({title:post.title},post),resolutionSource:'okdata'} :
        await archive(config.archive,post,snapshot,{prefix:snapshot.resolutionSource?'server-':'browser-'});
      if (!isCurrent()) return true;
      let media={...browser,coverage:classifyBrowserAssets(browser)};
      if (!media.coverage.usable&&backup) {
        try { media=await backup(post,media,isCurrent,{cacheOnly:seed.cacheOnly===true}); }
        catch (error) {
          if (!isCurrent()) return true;
          if (error.retry && (error.retryAt || (seed.backupAttempts||0)<3)) {
            db.prepare('UPDATE browser_material SET snapshot=?,lease=?,claim_id=NULL,updated=? WHERE post_id=? AND claim_id=?')
              .run(JSON.stringify({...browser,...(direct&&{resolver:'okdata',cacheOnly:seed.cacheOnly===true}),
                ...(error.retryReason&&{retryReason:error.retryReason}),
                backupAttempts:(seed.backupAttempts||0)+Number(!error.retryAt)}),
                error.retryAt||Date.now()+(error.retryDelayMs||60_000),Date.now(),row.post_id,claim);
            return true;
          }
          media.backupError=error.message;
          media.backupErrorCode=error.providerCode;
        }
      }
      if (!isCurrent()) return true;
      const assets=await prepareVideoFrames(config.archive,post,media,transcribe);
      if (assets.transcript&&!assets.speech) {
        assets.speech={state:'ready',source:'browser-captions'};
      }
      const coverage=classifyBrowserAssets(assets);
      if (direct&&!coverage.usable&&assets.receipts?.length) {
        const sources=[
          coverage.videoFile&&'视频',coverage.galleryFiles>0&&(coverage.galleryComplete?'图集':'部分图集'),coverage.coverFile&&'封面',
          coverage.speechText&&'口播或字幕',(assets.text?.trim()||assets.description?.trim())&&'原帖文字',
        ].filter(Boolean);
        if (sources.length) assets.analysisMedia=sources.join('、');
      }
      if (assets.speech||assets.receipts||assets.backupError) await writeAssetContent(config.archive,post,assets);
      if (!isCurrent()) return true;
      const ready=coverage.usable||Boolean(direct&&assets.analysisMedia);
      db.prepare('UPDATE browser_material SET state=?,assets=?,snapshot=null,lease=0,claim_id=NULL,updated=? WHERE post_id=? AND claim_id=?')
        .run(ready?'ready':coverage.hasSomething?'partial':'unavailable',JSON.stringify({...assets,coverage}),Date.now(),row.post_id,claim);
    } catch {
      if (isCurrent()) {
        db.prepare("UPDATE browser_material SET state='unavailable',snapshot=null,lease=0,claim_id=NULL,updated=? WHERE post_id=? AND claim_id=?")
          .run(Date.now(),row.post_id,claim);
      }
    } finally {
      clearInterval(heartbeat);
      active--;
      onSettled();
      if (timer&&okdataMode) kick();
    }
    return true;
  }
  const kick=()=>{
    for (let slot=active;slot<slots;slot++) tick().catch(error=>console.error('原帖素材归档失败',error.name));
  };
  return {
    kick,tick,busy:()=>active>0,
    start(){ if (!timer) { timer=setInterval(kick,2500);timer.unref();kick(); } },
    stop(){ clearInterval(timer);timer=undefined; },
  };
}
