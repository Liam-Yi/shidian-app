import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createApplication, configFromEnv } from '../server.mjs';
import { recoverInterruptedWork } from '../db.mjs';
import { decide, resolveMention } from '../match.mjs';
import { amapClient, archiveAssets, buildQwenInput, ServiceError, VideoInputError } from '../vendors.mjs';
import { okdataClient } from '../okdata.mjs';
import { classifyBrowserAssets } from '../browser-media.mjs';
import { qwenScreenClient } from '../food-screening.mjs';
import { poiAgent } from '../poi-agent.mjs';

const extensionId = 'a'.repeat(32);
const city = '上海', district = '杨浦区';
const point = {
  id:'B00152DA56', name:'天池拉面(延吉东路店)', city,district,address:'延吉东路557弄1-1号',
  lng:121.539175,lat:31.286616,dining:true,category:'中餐厅',url:'https://www.amap.com/place/B00152DA56',
};
const place = { name:'天池拉面', city, district, branch:'', address:'延吉东路', aliases:[], evidence:'杨浦的天池拉面' };
const providers = () => ({
  qwen:{ async extract(_post,assets) { assert.equal(assets.text,'杨浦的天池拉面'); return [place]; } },
  amap:{ async region(c,d) { assert.equal(c,city); assert.equal(d,district); return '310110'; },
    async search(_name, r) { assert.equal(r,'310110'); return [point]; },
    async map(points) { assert.equal(points[0].id,point.id); return new Response(new Uint8Array([137,80,78,71]),{headers:{'content-type':'image/png'}}); },
  },
});
const fakeBatch = (clientBatch='test-batch-01', id='7123456789012345678') => ({
  schemaVersion:1,platform:'douyin',source:'saved',clientBatch,items:[{id,title:'我收藏的探店内容',kind:'image',url:'https://www.douyin.com/note/' + id}],
  verification:{status:'complete_web_list',expectedCount:1},
});

function fixtureArchive(path,post,assets,options) {
  return archiveAssets(path,post,assets,{...options,fetcher:async url=>{
    const video=new URL(url).pathname.endsWith('.mp4');
    const heif=url.endsWith('.heif');
    const header=video?Buffer.from('0000ftypisom'):heif?Buffer.from('0000ftypheic'):Buffer.from('RIFF0000WEBP');
    return new Response(Buffer.concat([header,Buffer.alloc(60)]),
      {headers:{'Content-Type':video?'video/mp4':heif?'image/heif':'image/webp'}});
  }});
}

async function harness(t, overrides = {}, vendors = providers(), options = {}) {
  const folder = await mkdtemp(join(tmpdir(),'shidian-test-'));
  const app = createApplication({ ...configFromEnv({}),sourceMode:'browser',path:join(folder,'test.sqlite'),archive:join(folder,'private-media'),
    ...overrides },{ vendors,...options });
  app.server.listen(0,'127.0.0.1');
  await once(app.server,'listening');
  t.after(async () => {
    await new Promise(resolve=>app.server.close(resolve)); app.db.close();
    await rm(folder,{recursive:true,force:true});
  });
  const base = 'http://127.0.0.1:' + app.server.address().port;
  async function call(path, options = {}) {
    const headers = { ...(options.body !== undefined && {'Content-Type':'application/json',Origin:'http://localhost:4317'}), ...options.headers };
    const res = await fetch(base + path,{method:options.body !== undefined ? 'POST':'GET',...options,headers,
      ...(options.body !== undefined && {body:JSON.stringify(options.body)})});
    return { status:res.status,cookie:res.headers.get('set-cookie')?.split(';')[0],
      data:res.headers.get('content-type')?.includes('json') ? await res.json() : await res.arrayBuffer() };
  }
  async function register(username) {
    const result = await call('/api/register',{body:{username,password:'different-strong-password'}});
    assert.equal(result.status,201); assert.match(result.cookie,/^shidian_session=[\w-]{43}$/);
    return result.cookie;
  }
  async function pair(cookie) {
    const result=await call('/api/pair',{headers:{Cookie:cookie},body:{deviceId:extensionId}});
    assert.equal(result.status,200);
    return {Origin:'chrome-extension://' + extensionId,Authorization:'Bearer ' + result.data.token};
  }
  return {...app,call,register,pair,folder};
}

test('restart clears active claims while retaining scheduled retries and the original paid reservation',async t=>{
  const app=await harness(t,{sourceMode:'okdata'});
  const cookie=await app.register('restart-reader');
  const headers=await app.pair(cookie);
  const batch=fakeBatch('restart-fixture-batch');
  batch.items.push(fakeBatch('unused','7123456789012345679').items[0]);
  assert.equal((await app.call('/api/extension/import',{headers,body:batch})).status,201);
  const [active,waiting]=app.db.prepare('SELECT id FROM posts ORDER BY external_id').all();
  const future=Date.now()+600_000;
  const insert=app.db.prepare(`INSERT INTO browser_material(post_id,state,deadline,updated,lease,snapshot,claim_id)
    VALUES (?,'received',?,?,?,? ,?)`);
  insert.run(active.id,future,Date.now(),future,'{"resolver":"okdata"}','old-claim');
  insert.run(waiting.id,future,Date.now(),future,'{"resolver":"okdata","retryReason":"okdata_settlement"}',null);
  app.db.prepare('UPDATE posts SET lease=?,available=? WHERE id=?').run(future,future,waiting.id);
  app.db.prepare(`INSERT INTO paid_calls(post_id,operation,uuid,reserved,created,outcome)
    VALUES (?,'douyin.videos.get:full','existing-key',2000,?,'reserved')`).run(active.id,Date.now());
  assert.deepEqual(recoverInterruptedWork(app.db),{material:1,analysis:1,poi:0});
  assert.equal(app.db.prepare('SELECT lease FROM browser_material WHERE post_id=?').get(active.id).lease,0);
  assert.equal(app.db.prepare('SELECT lease FROM browser_material WHERE post_id=?').get(waiting.id).lease,future);
  assert.equal(app.db.prepare('SELECT available FROM posts WHERE id=?').get(waiting.id).available,future);
  assert.equal(app.db.prepare('SELECT uuid FROM paid_calls WHERE post_id=?').get(active.id).uuid,'existing-key');
  assert.deepEqual(recoverInterruptedWork(app.db),{material:0,analysis:0,poi:0});
});

test('registration, extension sync, native archive pipeline, replay, map and account separation', async t => {
  let agentCalls=0;
  const app=await harness(t,{},providers(),{browserArchive:fixtureArchive,
    poiAgent:async()=>{agentCalls++;}});
  app.poiFallback.start();
  assert.equal((await app.call('/api/state')).status,401);
  const reader=await app.register('餐厅收藏员');
  const other=await app.register('另一个账号');
  const endpoint='/api/extension/import';
  const headers=await app.pair(reader);
  assert.equal((await app.call('/api/extension/pair',{headers})).status,200);
  const response=await app.call(endpoint,{headers,body:{...fakeBatch(),captureOriginal:true}});
  assert.equal(response.status,201);
  assert.equal((await app.call(endpoint,{headers,body:{...fakeBatch(),captureOriginal:true}})).data.duplicate,true);
  assert.equal((await app.call(endpoint,{headers,body:fakeBatch('test-batch-02')})).status,201);
  await app.call('/api/extension/capture',{headers,body:{batchId:response.data.id,platform:'douyin',
    id:fakeBatch().items[0].id,snapshot:{title:'杨浦探店',caption:'杨浦的天池拉面',captionObserved:true,
      kind:'image',images:['https://sns-img.xhscdn.com/photo.webp'],expectedImages:1}}});
  for(let i=0;i<25;i++) {
    const state=await app.call('/api/state',{headers:{Cookie:reader}});
    if(state.data.counts.done) break;
    await new Promise(resolve=>setTimeout(resolve,15));
  }
  const {data}=await app.call('/api/state',{headers:{Cookie:reader}});
  assert.deepEqual(data.counts,{total:1,queued:0,done:1,failed:0,filtered:0});
  assert.ok(data.batches.every(batch=>batch.materialMissing===0&&batch.materialPending===0&&batch.analysisPending===0));
  assert.equal(data.places[0].id,point.id);
  assert.ok(data.places[0].sources[0].browserSource.capturedAt);
  assert.equal(data.places[0].sources[0].platform,'douyin');
  assert.equal(data.mediaCost,0);
  assert.match(await readFile(join(app.folder,'private-media',app.db.prepare('SELECT id FROM posts').get().id,'content.json'),'utf8'),/天池拉面/);
  assert.equal((await app.call('/api/state',{headers:{Cookie:other}})).data.places.length,0);
  assert.equal((await app.call('/api/map?focus='+point.id,{headers:{Cookie:reader}})).status,200);
  assert.equal((await app.call('/api/demo/import',{headers:{Cookie:other},body:{}})).data.count,3);
  const replay=(await app.call('/api/state',{headers:{Cookie:other}})).data;
  assert.equal(replay.places.length,21); assert.equal(replay.review.length,1); assert.equal(replay.mediaCost,0);
  const pending=replay.review[0];
  assert.ok(replay.places.find(item=>item.id===pending.selected.id).sources.some(source=>source.branchChoice===pending.id));
  assert.equal((await app.call('/api/review/'+pending.id,{headers:{Cookie:reader},body:{optionId:pending.options[0].id}})).status,404);
  assert.equal((await app.call('/api/review/'+pending.id,{headers:{Cookie:other},body:{optionId:pending.options[0].id}})).status,200);
  assert.equal((await app.call('/api/state',{headers:{Cookie:other}})).data.places.length,21);
  assert.equal((await app.call('/api/logout',{headers:{Cookie:reader},body:{}})).status,200);
  assert.equal((await app.call(endpoint,{headers,body:fakeBatch('test-batch-03')})).status,401);
  assert.equal(agentCalls,0);
});

test('iPhone app installs by URL and reads only the signed-in web account map',async t=>{
  const mobile={host:'127.0.0.1',port:0,origin:''};
  const app=await harness(t,{mobile});
  app.mobileServer.listen(0,mobile.host);
  await once(app.mobileServer,'listening');
  mobile.origin='http://127.0.0.1:'+app.mobileServer.address().port;
  const phone=(path,options={})=>fetch(mobile.origin+path,options);
  const post=(path,body,origin=mobile.origin,cookie)=>phone(path,{
    method:'POST',headers:{Origin:origin,'Content-Type':'application/json',...(cookie?{Cookie:cookie}:{})},body:JSON.stringify(body),
  });
  const desktop=await app.register('iphone-map-reader');
  await app.register('other-iphone-map-reader');
  const {data:install}=await app.call('/api/mobile/install');
  assert.equal(install.url,mobile.origin+'/mobile/');
  assert.match(install.image,/^data:image\/png;base64,/);
  const shell=await phone('/mobile/');
  assert.match(await shell.text(),/apple-mobile-web-app-capable/);
  assert.match(shell.headers.get('content-security-policy'),/manifest-src 'self'/);
  assert.equal((await (await phone('/mobile/manifest.webmanifest')).json()).display,'standalone');
  assert.equal((await phone('/api/mobile/map',{headers:{Cookie:desktop}})).status,401);
  const payload={username:'iphone-map-reader',password:'different-strong-password'};
  assert.equal((await post('/api/login',payload,'http://malicious.example')).status,403);
  const login=await post('/api/login',payload);
  assert.equal(login.status,200);
  const cookie=login.headers.get('set-cookie').split(';')[0];
  assert.match(cookie,/^shidian_map=[\w-]{43}$/);
  assert.equal((await app.call('/api/state',{headers:{Cookie:cookie}})).status,401);
  assert.equal((await phone('/api/state',{headers:{Cookie:cookie}})).status,404);
  assert.equal((await post('/api/register',{username:'no',password:'does-not-write'})).status,404);
  assert.equal((await phone('/install-ios')).status,404);
  assert.equal((await (await phone('/api/mobile/map',{headers:{Cookie:cookie}})).json()).places.length,0);

  const author={id:'MS4wLjABAAAApublic-author1',name:'探店甲'};
  const item=fakeBatch('iphone-author-batch');
  const headers=await app.pair(desktop);
  assert.equal((await app.call('/api/extension/import',{headers,body:{...item,source:'author',author}})).status,201);
  const postId=app.db.prepare('SELECT id FROM posts').get().id;
  app.db.prepare("UPDATE posts SET state='done',stage='done' WHERE id=?").run(postId);
  app.db.prepare('INSERT INTO sightings (id,post_id,source_name,signals,state,selected,options) VALUES (?,?,?,?,?,?,?)')
    .run('phone-shared-poi',postId,point.name,'{}','confirmed',JSON.stringify(point),'[]');
  const map=await (await phone('/api/mobile/map',{headers:{Cookie:cookie}})).json();
  assert.equal(map.places[0].id,point.id);
  assert.deepEqual(map.places[0].sources[0].originIds,[map.authors[0].id]);
  assert.equal(map.authors[0].name,author.name);
  assert.equal(map.batches,undefined);
  const other=await post('/api/login',{...payload,username:'other-iphone-map-reader'});
  assert.equal(other.status,200);
  assert.equal((await (await phone('/api/mobile/map',{headers:{Cookie:other.headers.get('set-cookie').split(';')[0]}})).json()).places.length,0);
  assert.equal((await post('/api/mobile/logout',{},mobile.origin,cookie)).status,200);
  assert.equal((await phone('/api/mobile/map',{headers:{Cookie:cookie}})).status,401);
});

test('paused service accepts retried index sync without starting material collection or analysis',async t=>{
  const app=await harness(t,{paused:true,sourceMode:'okdata',dailyBudget:10_000},providers(),{
    async screenTitles(){assert.fail('The paused app should not start screening');},
    backupClient:{async request(){assert.fail('The paused app should not call Okdata');}},
  });
  const reader=await app.register('paused-reader');
  const headers=await app.pair(reader);
  assert.deepEqual((await app.call('/health')).data,{ok:true,worker:false,paused:true});
  const sync=()=>app.call('/api/extension/import',{headers,body:{...fakeBatch(),captureOriginal:true}});
  const imported=await sync();
  assert.equal(imported.status,201);
  assert.equal(imported.data.paused,true);
  assert.deepEqual(imported.data.jobs,[]);
  const duplicate=await sync();
  assert.equal(duplicate.data.id,imported.data.id);
  assert.equal(duplicate.data.duplicate,true);
  const {data}=await app.call('/api/state',{headers:{Cookie:reader}});
  assert.equal(data.paused,true);
  assert.equal(data.batches.length,1);
  assert.equal(data.batches[0].screeningState,'waiting');
  assert.equal(data.counts.queued,1);
  assert.equal((await app.call('/api/imports/'+imported.data.id+'/resolve',{headers:{Cookie:reader},body:{}})).status,503);
  assert.equal((await app.call('/api/extension/resume',{headers,body:{batchId:imported.data.id,platform:'douyin'}})).status,503);
  assert.equal((await app.call('/api/extension/capture',{headers,body:{}})).status,503);
  assert.equal((await app.call('/api/imports/retry',{headers:{Cookie:reader},body:{}})).status,503);
  assert.equal(await app.browserWorker.tick(),false);
  assert.equal(await app.worker.tick(),false);
  assert.equal(app.db.prepare('SELECT count(*) AS n FROM browser_material').get().n,0);
  assert.equal(app.db.prepare('SELECT count(*) AS n FROM paid_calls').get().n,0);
});

test('author imports wait for Start analysis and share an existing personal POI',async t=>{
  let screenings=0;
  const app=await harness(t,{sourceMode:'okdata'},providers(),{screenTitles:async titles=>{
    screenings++;
    return titles.map(()=> 'keep');
  }});
  const reader=await app.register('author-reader');
  const pair=await app.pair(reader);
  const endpoint='/api/extension/import';
  const saved=await app.call(endpoint,{headers:pair,body:fakeBatch('personal-author-overlap')});
  const post=app.db.prepare('SELECT id FROM posts').get();
  app.db.prepare("UPDATE posts SET state='done',stage='done' WHERE id=?").run(post.id);
  app.db.prepare('INSERT INTO sightings (id,post_id,source_name,signals,state,selected,options) VALUES (?,?,?,?,?,?,?)')
    .run('existing-poi',post.id,place.name,'{}','confirmed',JSON.stringify(point),'[]');
  const douyin={...fakeBatch('douyin-author-batch'),source:'author',author:{
    id:'MS4wLjABAAAApublic-author1',name:'探店甲',avatar:'https://p3-pc.douyinpic.com/avatar.png',
  }};
  const synced=await app.call(endpoint,{headers:pair,body:douyin});
  assert.equal(saved.data.manualStart,true);
  assert.equal(synced.data.manualStart,true);
  assert.equal((await app.call(endpoint,{headers:pair,body:douyin})).data.duplicate,true);
  const authorId=app.db.prepare('SELECT id FROM authors').get().id;
  const xhs=await app.call(endpoint,{headers:pair,body:{
    ...fakeBatch('xiaohongshu-author-batch'),platform:'xiaohongshu',source:'author',
    author:{id:'5aab4a214eacab65188d5999',name:'探店乙',avatar:'https://example.org/tracking.gif',
      url:'https://www.xiaohongshu.com/user/profile/5aab4a214eacab65188d5999?xsec_token=example&xsec_source=pc_search&other=ignored'},
    verification:{status:'complete_web_list',reason:'item_limit'},
    items:[{id:'6731f0a2000000001b02c3d4',url:'https://www.xiaohongshu.com/explore/6731f0a2000000001b02c3d4',title:'上海美食'}],
  }});
  assert.equal(xhs.data.manualStart,true);
  await app.screen.tick();
  assert.equal(screenings,0);
  assert.deepEqual((await app.call('/api/state',{headers:{Cookie:reader}})).data.batches.map(batch=>batch.screeningState),
    ['waiting','waiting','waiting']);
  const started=await app.call('/api/imports/'+xhs.data.id+'/resolve',{headers:{Cookie:reader},body:{}});
  assert.equal(started.status,202);
  await app.screen.tick();
  assert.equal(screenings,1);
  const updated=await app.call(endpoint,{headers:pair,body:{
    ...douyin,clientBatch:'douyin-author-update',author:{...douyin.author,name:'探店甲（改名）'},
  }});
  assert.equal(updated.data.manualStart,true);
  const data=(await app.call('/api/state',{headers:{Cookie:reader}})).data;
  assert.equal(data.counts.total,2);
  assert.equal(data.places.length,1);
  assert.deepEqual(new Set(data.places[0].sources[0].originIds),new Set(['personal',authorId]));
  assert.equal(data.authors.find(author=>author.id===authorId).name,'探店甲（改名）');
  const xhsAuthor=data.authors.find(author=>author.platform==='xiaohongshu');
  assert.equal(xhsAuthor.avatar,'');
  assert.equal(new URL(xhsAuthor.url).search,'?xsec_token=example&xsec_source=pc_search');
  const xhsBatch=data.batches.find(batch=>batch.id===xhs.data.id);
  assert.equal(xhsBatch.screeningState,'ready');
  assert.equal(data.batches.find(batch=>batch.id===updated.data.id).screeningState,'waiting');
  assert.equal(xhsBatch.verified.reason,'item_limit');
  assert.equal(xhsBatch.verified.status,'unverified_or_partial');
  const stranger=await app.register('author-stranger');
  assert.deepEqual((await app.call('/api/state',{headers:{Cookie:stranger}})).data.authors,[]);
});

test('analysis waits until the whole batch is screened, then only retained posts reach Okdata',async t=>{
  const secondGroup=Promise.withResolvers();
  const release=Promise.withResolvers();
  const paid=[];
  const groups=[];
  const app=await harness(t,{sourceMode:'okdata',dailyBudget:10_000},providers(),{
    browserArchive:fixtureArchive,
    async screenTitles(titles){
      groups.push(titles);
      if (groups.length===2) { secondGroup.resolve();await release.promise; }
      return titles.map(title=>title.endsWith('穿搭')?'exclude':title.includes('拉面')?'keep':'uncertain');
    },
    backupClient:{async request(capability,args,max){
      paid.push({capability,id:args.id,max});
      return {billed:2000,meta:{fetched_at:'2026-12-09T00:00:00Z'},
        payload:{type:'image',text:'杨浦的天池拉面',images:['https://p3-pc-sign.douyinpic.com/sample.webp']}};
    }},
  });
  const reader=await app.register('screening-reader');
  const headers=await app.pair(reader);
  const items=Array.from({length:37},(_,index)=>{
    const item=fakeBatch('screening-batch','712345678901234'+String(index).padStart(4,'0')).items[0];
    return {...item,title:index===0?'':index===3?'上海杨浦区拉面':index===36?'今年的旅行回忆':'城市日常穿搭'};
  });
  const synced=await app.call('/api/extension/import',{headers,body:{...fakeBatch('screening-batch'),items,captureOriginal:true}});
  assert.equal(synced.status,201);
  assert.equal(synced.data.manualStart,true);
  assert.deepEqual(synced.data.jobs,[]);
  assert.equal(await app.browserWorker.tick(),false);
  assert.equal(groups.length,0);
  const endpoint='/api/imports/'+synced.data.id+'/resolve';
  const start=()=>app.call(endpoint,{headers:{Cookie:reader},body:{}});
  try {
    assert.equal((await start()).status,202);
    await secondGroup.promise;
    assert.equal((await start()).status,202);
    assert.equal(await app.browserWorker.tick(),false);
    assert.deepEqual(paid,[]);
    const state=(await app.call('/api/state',{headers:{Cookie:reader}})).data;
    assert.equal(state.batches[0].screeningPending,1);
    assert.equal(state.counts.filtered,34);
    assert.equal(state.batches[0].screeningState,'screening');
  } finally { release.resolve(); }
  for (let n=0;n<100;n++) {
    await app.browserWorker.tick();
    await app.worker.tick();
    if (app.db.prepare("SELECT count(*) AS n FROM posts WHERE state='done'").get().n===3) break;
    await new Promise(resolve=>setTimeout(resolve,10));
  }
  assert.deepEqual(groups.map(group=>group.length),[35,1]);
  assert.deepEqual(paid.map(call=>call.id).sort(),[0,3,36].map(index=>items[index].id));
  assert.ok(paid.every(call=>call.capability==='douyin.videos.get'&&call.max===2000));
  const state=(await app.call('/api/state',{headers:{Cookie:reader}})).data;
  assert.deepEqual(state.counts,{total:37,queued:0,done:3,failed:0,filtered:34});
  assert.equal(state.batches[0].screeningState,'ready');
  assert.equal(state.mediaCost,0.006);
  assert.equal(state.places[0].sources[0].browserSource,null);
  assert.equal(state.places[0].sources[0].receipts[0].source,'Okdata');
  await start();
  assert.equal(paid.length,3);
});

test('malformed screening never sends Xiaohongshu posts to Okdata, and a retry obeys the budget switch',async t=>{
  let classifyCalls=0;
  const classify=qwenScreenClient({key:'test-key',base:'https://model.example/v1',model:'qwen3.8-flash'},async (url,request)=>{
    classifyCalls++;
    assert.equal(url,'https://model.example/v1/chat/completions');
    const payload=JSON.parse(request.body);
    assert.equal(payload.model,'qwen3.8-flash');
    assert.equal(payload.enable_thinking,false);
    assert.deepEqual(JSON.parse(payload.messages[1].content),[{id:1,title:'上海的一家咖啡馆'}]);
    const content=classifyCalls===1?'{}':JSON.stringify({items:[{id:1,verdict:'keep'}]});
    return Response.json({choices:[{message:{content}}]});
  });
  const app=await harness(t,{sourceMode:'okdata',dailyBudget:0},providers(),{
    screenTitles:classify,backupClient:{async request(){assert.fail('No paid calls at zero budget');}},
  });
  const reader=await app.register('screening-retry-reader');
  const headers=await app.pair(reader);
  const id='1234567890abcdef12345678';
  const body={...fakeBatch('screening-retry'),platform:'xiaohongshu',items:[{
    id,title:'上海的一家咖啡馆',kind:'image',url:'https://www.xiaohongshu.com/explore/'+id,
  }]};
  const synced=await app.call('/api/extension/import',{headers,body});
  const endpoint='/api/imports/'+synced.data.id+'/resolve';
  const start=()=>app.call(endpoint,{headers:{Cookie:reader},body:{}});
  const state=async()=>(await app.call('/api/state',{headers:{Cookie:reader}})).data;
  assert.equal((await start()).status,202);
  assert.equal((await state()).batches[0].screeningState,'error');
  assert.equal(app.db.prepare('SELECT count(*) AS n FROM browser_material').get().n,0);
  assert.equal((await start()).status,202);
  assert.equal((await state()).batches[0].screeningState,'ready');
  assert.equal((await state()).okdataReady,false);
  assert.equal(await app.browserWorker.tick(),false);
  assert.equal(app.db.prepare('SELECT count(*) AS n FROM paid_calls').get().n,0);
  assert.equal(classifyCalls,2);
});

test('Okdata collects five posts concurrently and reserves their cost before dispatch',async t=>{
  const calls=[];
  const release=Promise.withResolvers();
  const recognitionGate=Promise.withResolvers();
  const matchGate=Promise.withResolvers();
  const recognition=[],poi=[];
  const vendor=providers();
  vendor.qwen.extract=async(post)=>{recognition.push(post.id);await recognitionGate.promise;return [place];};
  vendor.amap.search=async()=>{poi.push(1);await matchGate.promise;return [point];};
  const app=await harness(t,{sourceMode:'okdata',dailyBudget:175000},vendor,{
    browserArchive:fixtureArchive,
    screenTitles:async titles=>titles.map(()=> 'keep'),
    backupClient:{async request(_capability,args,max,key){
      calls.push({id:args.id,max,key});
      await release.promise;
      return {billed:35000,payload:{type:'image',text:'杨浦的天池拉面',images:['http://sns-i14-ae.rednotecdn.com/photo.heif']}};
    }},
  });
  const cookie=await app.register('parallel-material-reader');
  const headers=await app.pair(cookie);
  const items=Array.from({length:6},(_,index)=>{
    const id='1234567890abcdef1234567'+index;
    return {id,title:'上海杨浦拉面',kind:'image',url:'https://www.xiaohongshu.com/explore/'+id};
  });
  const synced=await app.call('/api/extension/import',{headers,body:{...fakeBatch('parallel-archive'),platform:'xiaohongshu',items}});
  try {
    assert.equal((await app.call('/api/imports/'+synced.data.id+'/resolve',{headers:{Cookie:cookie},body:{}})).status,202);
    assert.equal(calls.length,5);
    assert.equal(new Set(calls.map(call=>call.key)).size,5);
    assert.ok(calls.every(call=>call.max===35000));
    assert.equal(await app.browserWorker.tick(),false);
    assert.equal(app.db.prepare("SELECT sum(reserved) AS total FROM paid_calls WHERE outcome='reserved'").get().total,175000);
    app.worker.start();
    release.resolve();
    for (let attempts=0;attempts<60&&recognition.length<5;attempts++) await new Promise(resolve=>setTimeout(resolve,10));
    assert.equal(new Set(recognition).size,5);
    recognitionGate.resolve();
    for (let attempts=0;attempts<60&&poi.length<5;attempts++) await new Promise(resolve=>setTimeout(resolve,10));
    assert.equal(poi.length,5);
  } finally { release.resolve();recognitionGate.resolve();matchGate.resolve(); }
  for (let attempts=0;attempts<60;attempts++) {
    await app.worker.tick();
    if (app.db.prepare("SELECT count(*) AS n FROM posts WHERE state='done'").get().n===5) break;
    await new Promise(resolve=>setTimeout(resolve,10));
  }
  assert.equal(await app.browserWorker.tick(),true);
  assert.equal(calls.length,5);
  assert.equal(app.db.prepare('SELECT sum(billed) AS total FROM paid_calls').get().total,175000);
  const deferred=app.db.prepare("SELECT lease FROM browser_material WHERE state='received' AND lease>? ").all(Date.now());
  assert.equal(deferred.length,1);
  const state=(await app.call('/api/state',{headers:{Cookie:cookie}})).data;
  assert.equal(state.batches[0].materialBudgetWaiting,1);
  assert.equal(state.nextBudgetAt,deferred[0].lease);
  const archived=app.db.prepare("SELECT id,title,assets FROM posts WHERE state='done' LIMIT 1").get();
  const units=await buildQwenInput(join(app.folder,'private-media'),archived,JSON.parse(archived.assets));
  assert.match(units.find(unit=>unit.type==='image_url').image_url.url,/^data:image\/heic;base64,/);
});

test('incomplete browser galleries stay queued for a fresh sync', async t => {
  const vendor=providers();
  const captions=[];
  vendor.qwen.extract=async (_post,assets)=>{
    captions.push({text:assets.text,hashtags:assets.hashtags,browserSource:assets.browserSource});
    return [place];
  };
  const app=await harness(t,{},vendor,{browserArchive:fixtureArchive});
  const cookie=await app.register('browser-reader');
  const headers=await app.pair(cookie);
  const stranger=await app.pair(await app.register('stranger'));
  for (const [i,expected] of [1,2].entries()) {
    const batch={...fakeBatch('browser-native-'+i,'712345678901234567'+i),captureOriginal:true};
    const result=await app.call('/api/extension/import',{headers,body:batch});
    assert.equal(result.status,201);
    assert.equal(result.data.jobs.length,1);
    assert.equal((await app.worker.tick()),false);
    const body={batchId:result.data.id,platform:batch.platform,id:batch.items[0].id,snapshot:{
      title:'店铺图文',caption:'网页版正文',captionObserved:true,kind:'image',
      expectedImages:expected,images:['https://p3-pc-sign.douyinpic.com/sample.webp'],hashtags:['上海美食'],
    }};
    assert.equal((await app.call('/api/extension/capture',{headers:stranger,body})).status,404);
    assert.equal((await app.call('/api/extension/capture',{headers,body})).data.state,'received');
    const materialRow=()=>app.db.prepare('SELECT state FROM browser_material WHERE post_id=(SELECT id FROM posts WHERE external_id=?)').get(body.id);
    for(let n=0;n<30 && materialRow().state==='received';n++) await new Promise(resolve=>setTimeout(resolve,10));
    assert.equal(materialRow().state,expected===1?'ready':'partial');
    assert.equal(captions.length,1);
    assert.equal(captions[0].text,'网页版正文');
    assert.deepEqual(captions[0].hashtags,['上海美食']);
    assert.equal(captions[0].browserSource.coverage.mediaComplete,true);
    if (expected===2) {
      const update=await app.call('/api/extension/import',{headers,body:{...batch,clientBatch:'fresh-browser-batch'}});
      assert.equal(update.data.jobs[0].id,body.id);
    }
  }
});

test('deleting a batch cancels exclusive work and lets a retained batch resume shared work',async t=>{
  const app=await harness(t,{},providers(),{browserArchive:fixtureArchive});
  const owner=await app.register('batch-owner');
  const other=await app.register('other-batch-owner');
  const headers=await app.pair(owner);
  const stranger=await app.pair(other);
  const body={...fakeBatch('prior-batch-01'),captureOriginal:true};
  const exclusive=fakeBatch('single-unused','7123456789012345679').items[0];
  body.items.push(exclusive);
  const shared=body.items[0];
  const old=(await app.call('/api/extension/import',{headers,body})).data;
  const latest=(await app.call('/api/extension/import',{headers,body:fakeBatch('newest-batch-01')})).data;
  const endpoint='/api/imports/'+old.id;
  const remove=(cookie,origin='http://localhost:4317')=>app.call(endpoint,{
    method:'DELETE',headers:{Cookie:cookie,Origin:origin},
  });
  assert.equal((await remove(other)).status,404);
  assert.equal((await remove(owner,'https://elsewhere.example')).status,403);
  assert.equal((await remove(owner)).status,200);
  assert.equal((await remove(owner)).status,404);
  assert.equal((await app.call('/api/extension/import',{headers,body})).status,410);
  assert.equal(app.db.prepare('SELECT state FROM posts WHERE external_id=?').get(exclusive.id).state,'cancelled');
  const resume={batchId:latest.id,platform:'douyin'};
  assert.equal((await app.call('/api/extension/resume',{headers:stranger,body:resume})).status,404);
  const resumed=await app.call('/api/extension/resume',{headers,body:resume});
  assert.equal(resumed.status,200);
  assert.deepEqual(resumed.data.jobs.map(job=>job.id),[shared.id]);
  const state=(await app.call('/api/state',{headers:{Cookie:owner}})).data;
  assert.deepEqual(state.batches.map(batch=>batch.id),[latest.id]);
  assert.equal(state.batches[0].materialMissing,0);
  assert.equal(state.batches[0].materialPending,1);
  assert.equal(state.batches[0].analysisPending,0);
  assert.deepEqual(state.counts,{total:1,queued:1,done:0,failed:0,filtered:0});
  assert.equal(state.material.pending,1);
  const snapshot={title:'杨浦探店',caption:'杨浦的天池拉面',captionObserved:true,
    kind:'image',images:['https://sns-img.xhscdn.com/photo.webp'],expectedImages:1};
  assert.equal((await app.call('/api/extension/capture',{headers,body:{
    batchId:old.id,platform:'douyin',id:exclusive.id,snapshot,
  }})).status,404);
  assert.equal((await app.call('/api/extension/capture',{headers,body:{
    batchId:old.id,platform:'douyin',id:shared.id,snapshot,
  }})).status,202);
  for (let i=0;i<30&&app.db.prepare('SELECT state FROM posts WHERE external_id=?').get(shared.id).state!=='done';i++) {
    await new Promise(resolve=>setTimeout(resolve,10));
  }
  assert.equal((await app.call('/api/imports/'+latest.id,{method:'DELETE',headers:{Cookie:owner,Origin:'http://localhost:4317'}})).status,200);
  const after=(await app.call('/api/state',{headers:{Cookie:owner}})).data;
  assert.equal(after.batches.length,0);
  assert.equal(after.counts.total,0);
  assert.deepEqual(after.places.map(place=>place.id),[point.id]);
});

test('deleted in-flight analysis cannot write results into a subsequently reimported task',async t=>{
  const started=Promise.withResolvers();
  const release=Promise.withResolvers();
  const vendor=providers();
  let calls=0;
  vendor.qwen.extract=async ()=>{
    if (++calls===1) {
      started.resolve();
      await release.promise;
    }
    return [place];
  };
  const app=await harness(t,{},vendor,{browserArchive:fixtureArchive});
  const reader=await app.register('inflight-batch-reader');
  const headers=await app.pair(reader);
  const body={...fakeBatch('inflight-batch-01'),captureOriginal:true};
  const batch=(await app.call('/api/extension/import',{headers,body})).data;
  await app.call('/api/extension/capture',{headers,body:{
    batchId:batch.id,platform:'douyin',id:body.items[0].id,snapshot:{
      caption:'杨浦的天池拉面',captionObserved:true,kind:'image',
      images:['https://sns-img.xhscdn.com/photo.webp'],expectedImages:1,
    },
  }});
  try {
    await started.promise;
    const {data:status}=await app.call('/api/state',{headers:{Cookie:reader}});
    assert.equal(status.batches[0].materialMissing,0);
    assert.equal(status.batches[0].analysisPending,1);
    assert.equal((await app.call('/api/imports/'+batch.id,{method:'DELETE',headers:{Cookie:reader,Origin:'http://localhost:4317'}})).status,200);
    assert.equal(app.db.prepare('SELECT state FROM posts').get().state,'cancelled');
    await app.call('/api/extension/import',{headers,body:fakeBatch('inflight-reimport-02')});
    assert.equal(app.db.prepare('SELECT state FROM posts').get().state,'queued');
  } finally { release.resolve(); }
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(app.db.prepare('SELECT count(*) AS count FROM sightings').get().count,0);
  assert.equal(await app.worker.tick(),true);
  assert.equal(app.db.prepare('SELECT state FROM posts').get().state,'done');
  assert.equal(app.db.prepare('SELECT count(*) AS count FROM sightings').get().count,1);
});

test('browser archive rejects fake media, truncated responses and unapproved redirects', async t => {
  const folder=await mkdtemp(join(tmpdir(),'shidian-test-media-'));
  t.after(()=>rm(folder,{recursive:true,force:true}));
  const bytes=Buffer.concat([Buffer.from('RIFF0000WEBP'),Buffer.alloc(60)]);
  const cdn='https://sns-img.xhscdn.com';
  const result=await archiveAssets(folder,{id:'sample',platform:'xiaohongshu'},{
    kind:'image',captionObserved:true,expectedImages:4,text:'图文',hashtags:[],
    items:['ok','generic-mime','full-range','truncated','wrong-header','redirect'].map(name=>({kind:'image',role:'gallery',urls:[cdn+'/'+name]})),
  },{prefix:'browser-',fetcher:async href=>{
    assert.ok(href.startsWith(cdn));
    const mime={'Content-Type':'image/webp'};
    if(href.endsWith('/redirect')) return new Response(null,{status:302,headers:{Location:'http://127.0.0.1/image.webp'}});
    if(href.endsWith('/truncated')) return new Response(bytes,{status:206,headers:mime});
    if(href.endsWith('/full-range')) return new Response(bytes,{status:206,headers:{...mime,'Content-Range':`bytes 0-${bytes.length-1}/${bytes.length}`}});
    if(href.endsWith('/generic-mime')) return new Response(bytes,{headers:{'Content-Type':'application/octet-stream'}});
    return new Response(href.endsWith('/ok')?bytes:Buffer.alloc(84),{headers:mime});
  }});
  assert.deepEqual(result.items.map(item=>Boolean(item.file)),[true,true,true,false,false,false]);
  assert.equal(classifyBrowserAssets(result).usable,false);
});

test('a valid Okdata caption can be analyzed when its image encoding is unsupported',async t=>{
  const vendor=providers();
  vendor.qwen.extract=async (_post,assets)=>{
    assert.equal(assets.text,'杨浦的天池拉面');
    assert.equal(assets.analysisMedia,'原帖文字');
    assert.deepEqual(assets.items,[]);
    return [place];
  };
  const app=await harness(t,{sourceMode:'okdata',dailyBudget:2000},vendor,{
    screenTitles:async()=>['keep'],
    browserArchive:(path,post,assets,options)=>archiveAssets(path,post,assets,{...options,fetcher:async()=>
      new Response(Buffer.concat([Buffer.from('0000ftypvvic'),Buffer.alloc(60)]),{headers:{'Content-Type':'image/vvic'}})}),
    backupClient:{async request(capability){
      assert.equal(capability,'douyin.videos.get');
      return {billed:2000,payload:{type:'image',text:'杨浦的天池拉面',images:['https://p3-sign.douyinpic.com/photo']}};
    }},
  });
  const cookie=await app.register('partial-media-reader');
  const headers=await app.pair(cookie);
  const batch=await app.call('/api/extension/import',{headers,body:fakeBatch('partial-vvic-image')});
  await app.call('/api/imports/'+batch.data.id+'/resolve',{headers:{Cookie:cookie},body:{}});
  for (let tries=0;tries<30&&app.db.prepare('SELECT state FROM posts').get().state!=='done';tries++) {
    await app.worker.tick();
    await new Promise(resolve=>setTimeout(resolve,10));
  }
  const {data}=await app.call('/api/state',{headers:{Cookie:cookie}});
  assert.equal(data.counts.done,1);
  assert.equal(data.material.ready,0);
  assert.equal(data.material.partialReady,1);
  assert.equal(data.places[0].sources[0].analysisMedia,'原帖文字');
});

test('archived audio can supplement a missing name before POI matching',async t=>{
  const vendor=providers();
  let sawSpeech=false;
  const order=[];
  vendor.qwen.extract=async (post,assets)=>{
    order.push('识别');
    if (!assets.transcript) return [];
    assert.equal(assets.transcript,'这家是天池拉面');
    const parts=await buildQwenInput(join(app.folder,'private-media'),post,assets);
    assert.match(parts[0].text,/1–4秒/);
    assert.equal(parts[1].type,'video_url');
    sawSpeech=true;
    return [place];
  };
  const search=vendor.amap.search;
  vendor.amap.search=async (...args)=>{order.push('匹配');return search(...args);};
  const app=await harness(t,{},vendor,{browserArchive:fixtureArchive,transcribe:async path=>{
    order.push('本地转写');
    assert.match(path,/browser-0\.mp4$/);
    assert.ok((await readFile(path)).includes('ftypisom'));
    return {state:'ready',text:'这家是天池拉面',segments:[{start:1,end:4,text:'这家是天池拉面'}]};
  }});
  const cookie=await app.register('video-reader');
  const headers=await app.pair(cookie);
  const batch={...fakeBatch(),captureOriginal:true};
  batch.items[0].kind='video';
  batch.items[0].url=batch.items[0].url.replace('/note/','/video/');
  const {data}=await app.call('/api/extension/import',{headers,body:batch});
  await app.call('/api/extension/capture',{headers,body:{batchId:data.id,platform:batch.platform,id:batch.items[0].id,
    snapshot:{kind:'video',caption:'探店',captionObserved:true,videos:['https://v1.douyinvod.com/film.mp4']}}});
  for (let n=0;n<30&&app.db.prepare('SELECT state FROM posts').get().state!=='done';n++) {
    await new Promise(resolve=>setTimeout(resolve,10));
  }
  assert.ok(sawSpeech);
  assert.deepEqual(order,['识别','本地转写','识别','匹配']);
  const state=(await app.call('/api/state',{headers:{Cookie:cookie}})).data;
  assert.equal(state.material.speechReady,1);
  assert.equal(state.counts.done,1);
});

test('Douyin backup requests full detail and missing video files during acquisition',async t=>{
  const calls=[];
  let transcriptions=0;
  const vendor=providers();
  const order=[];
  vendor.qwen.extract=async (post,assets)=>{
    order.push('识别');
    assert.equal(assets.text,'杨浦的天池拉面，在延吉东路');
    assert.ok(assets.hashtags.includes('杨浦美食'));
    assert.equal(assets.description,'镜头里有延吉东路门牌');
    assert.equal(assets.items.find(item=>item.role==='cover')?.file?.mime,'image/webp');
    assert.equal(new URL(assets.items.find(item=>item.kind==='video').urls[0]).searchParams.get('cs'),'2');
    const parts=await buildQwenInput(join(app.folder,'private-media'),post,assets);
    assert.match(parts[0].text,/镜头里有延吉东路门牌/);
    assert.equal(assets.transcript,'');
    return [place];
  };
  const app=await harness(t,{dailyBudget:4000},vendor,{
    browserArchive:fixtureArchive,
    backupClient:{async request(capability,args,max,id,view){
      calls.push({capability,args,max,id,view});
      order.push('备用取材');
      const payload=capability==='douyin.videos.get'?
        {type:'video',text:'杨浦的天池拉面，在延吉东路',description:'镜头里有延吉东路门牌',hashtags:['杨浦美食']}:
        {type:'video',cover_url:'https://p3-pc-sign.douyinpic.com/cover.webp',files:[
          {kind:'video',url:'https://v1.douyinvod.com/narrow.mp4?cs=5',size_bytes:50},
          {kind:'video',url:'https://v1.douyinvod.com/film.mp4?cs=2',size_bytes:100},
        ]};
      return {payload,billed:2000,meta:{fetched_at:'2026-12-09T03:00:00Z'}};
    }},
    transcribe:async()=>{transcriptions++;return {state:'ready',text:'自有后台转写',segments:[]};},
  });
  const cookie=await app.register('fallback-reader');
  const headers=await app.pair(cookie);
  const batch={...fakeBatch(),captureOriginal:true};
  batch.items[0].url=batch.items[0].url.replace('/note/','/video/');
  const {data}=await app.call('/api/extension/import',{headers,body:batch});
  await app.call('/api/extension/capture',{headers,body:{batchId:data.id,id:batch.items[0].id,platform:'douyin',
    snapshot:{kind:'video',caption:'杨浦的天池拉面',captionObserved:true,videos:[]}}});
  for(let n=0;n<30&&app.db.prepare('SELECT state FROM posts').get().state!=='done';n++) {
    await new Promise(resolve=>setTimeout(resolve,10));
  }
  const state=(await app.call('/api/state',{headers:{Cookie:cookie}})).data;
  assert.equal(state.counts.done,1);
  assert.deepEqual(order,['备用取材','备用取材','识别']);
  assert.deepEqual(calls.map(call=>[call.capability,call.max,call.view]),[
    ['douyin.videos.get',2000,'full'],['douyin.videos.media.get',2000,'full'],
  ]);
  for (const call of calls) assert.match(call.id,/^[0-9a-f-]{36}$/);
  assert.notEqual(calls[0].id,calls[1].id);
  assert.equal(transcriptions,0);
  assert.equal(state.places[0].sources[0].receipts[0].meta.fetched_at,'2026-12-09T03:00:00Z');
});

test('unreadable video is retried with a compatible file or with archived evidence',async t=>{
  for (const canConvert of [true,false]) {
    const vendor=providers();
    let videoRequests=0;
    vendor.qwen.extract=async (_post,assets)=>{
      const video=assets.items.find(item=>item.kind==='video');
      if (video?.file.filename==='browser-0.mp4') {
        videoRequests++;
        throw new VideoInputError();
      }
      if (canConvert) {
        assert.equal(video?.file.filename,'vision-h264.mp4');
      } else {
        assert.equal(video,undefined);
        assert.equal(assets.transcript,'杨浦的天池拉面');
        assert.equal(assets.items[0].role,'cover');
      }
      return [place];
    };
    const app=await harness(t,{},vendor,{browserArchive:fixtureArchive,async transcribe(path,mode){
      if (mode==='compatible') {
        if (!canConvert) return {};
        const bytes=await readFile(path);
        await writeFile(join(dirname(path),'vision-h264.mp4'),bytes);
        return {file:{filename:'vision-h264.mp4',mime:'video/mp4',size:bytes.length}};
      }
      return {state:'ready',text:'杨浦的天池拉面'};
    }});
    const cookie=await app.register('video-recovery-reader');
    const headers=await app.pair(cookie);
    const batch={...fakeBatch(),captureOriginal:true};
    batch.items[0].url=batch.items[0].url.replace('/note/','/video/');
    const {data}=await app.call('/api/extension/import',{headers,body:batch});
    await app.call('/api/extension/capture',{headers,body:{batchId:data.id,id:batch.items[0].id,platform:'douyin',snapshot:{
      kind:'video',caption:'杨浦的天池拉面',captionObserved:true,
      videos:['https://v1.douyinvod.com/film.mp4'],covers:['https://p3-pc-sign.douyinpic.com/cover.webp'],
    }}});
    for (let tries=0;tries<50&&app.db.prepare('SELECT state FROM posts').get().state!=='done';tries++) {
      await new Promise(resolve=>setTimeout(resolve,10));
    }
    const state=(await app.call('/api/state',{headers:{Cookie:cookie}})).data;
    assert.equal(videoRequests,1);
    assert.equal(state.counts.done,1);
    assert.equal(state.mediaCost,0);
    assert.equal(state.places[0].sources[0].analysisMedia,canConvert?'H.264 转码视频':'口播或字幕、封面、原帖文字');
  }
});

test('Xiaohongshu backup uses one video detail request for the full asset bundle',async t=>{
  const calls=[];
  const vendor=providers();
  vendor.qwen.extract=async (_post,assets)=>{
    assert.equal(assets.text,'杨浦的天池拉面');
    assert.equal(assets.description,'延吉东路店');
    assert.equal(assets.transcript,'原帖的字幕');
    assert.equal(assets.speech.source,'platform-captions-via-okdata');
    assert.equal(assets.items.length,2);
    return [place];
  };
  const app=await harness(t,{dailyBudget:43000},vendor,{
    browserArchive:fixtureArchive,
    backupClient:{async request(capability,_args,max,_id,view){
      calls.push([capability,max,view]);
      return {payload:{type:'video',title:'探店视频',text:'杨浦的天池拉面',description:'延吉东路店',
        images:['https://sns-i14-ae.rednotecdn.com/cover.webp'],
        ext:{video_url:'https://sns-v27-ae.rednotecdn.com/film.mp4',subtitles:[{text:'原帖的字幕'}]}},billed:43000};
    }},
  });
  const cookie=await app.register('xhs-backup-reader');
  const headers=await app.pair(cookie);
  const id='664300e2000000001e03852a';
  const batch={...fakeBatch('xhs-backup-batch',id),platform:'xiaohongshu',captureOriginal:true,
    items:[{id,kind:'video',url:'https://www.xiaohongshu.com/explore/'+id,title:'探店'}]};
  const {data}=await app.call('/api/extension/import',{headers,body:batch});
  const capture=await app.call('/api/extension/capture',{headers,body:{batchId:data.id,id,platform:batch.platform,
    snapshot:{reason:'unavailable'}}});
  assert.equal(capture.status,202);
  for(let n=0;n<30&&app.db.prepare('SELECT state FROM posts').get().state!=='done';n++) {
    await new Promise(resolve=>setTimeout(resolve,10));
  }
  const {data:state}=await app.call('/api/state',{headers:{Cookie:cookie}});
  assert.equal(state.counts.done,1);
  assert.deepEqual(calls,[['xiaohongshu.videos.get',43000,'full']]);
});

test('Okdata sends the full view without a field filter at the per-call price cap',async ()=>{
  let sent;
  const client=okdataClient('fixture-key',async (_url,request)=>{
    const packet=JSON.parse(request.body);
    if (packet.method==='initialize') return Response.json({result:{protocolVersion:'2025-03-26'}});
    if (packet.method==='notifications/initialized') return new Response(null,{status:202});
    sent=packet.params.arguments;
    return Response.json({result:{structuredContent:{data:{type:'image'},billing:{charged_usd:0.035}}}});
  });
  await client.request('xiaohongshu.notes.get',{id:'664300e2000000001e03852a'},35000,'mock-id');
  assert.equal(sent.view,'full');
  assert.equal(sent.max_price,'0.035000');
  assert.equal(sent.idempotency_key,'mock-id');
  assert.equal(Object.hasOwn(sent,'fields'),false);
});

test('Okdata retains the upstream error, retry instructions and unsettled receipt',async ()=>{
  const client=okdataClient('fixture-key',async (_url,request)=>{
    const packet=JSON.parse(request.body);
    if (packet.method==='initialize') return Response.json({result:{protocolVersion:'2025-03-26'}});
    if (packet.method==='notifications/initialized') return new Response(null,{status:202});
    const value=packet.params.arguments.what==='receipt'
      ? 'Receipt for abc: xiaohongshu.videos.get, released, charged $0. Nothing was charged.\nError: fetch_failed.'
      : packet.params.name==='account'?'Degraded now (still taking calls): xiaohongshu.videos.get.':
      packet.params.arguments.id==='first'?'Error fetch_failed: The request failed on the platform\'s side.\nCharged: no.\nRetry: not right away. Wait a minute or more and stop after two failures in a row.\nRequest ID: fixture-request':
      'Error settlement_unknown: The charge is still being reconciled.\nRetry: wait 90 seconds.\nRequest ID: fixture-unsettled';
    return Response.json({result:{isError:packet.params.name!=='account',content:[{type:'text',text:value}]}});
  });
  assert.deepEqual([...await client.degraded()],['xiaohongshu.videos.get']);
  assert.deepEqual(await client.receipt('abc'),{capability:'xiaohongshu.videos.get',state:'released',billed:0,code:'fetch_failed'});
  await assert.rejects(client.request('xiaohongshu.videos.get',{id:'first'},43000,'probe'),{
    providerCode:'fetch_failed',retry:true,uncertain:false,billed:0,retryDelayMs:60000,retryLimit:2,requestId:'fixture-request',
  });
  await assert.rejects(client.request('xiaohongshu.videos.get',{id:'second'},43000,'reused-key'),{
    providerCode:'settlement_unknown',retry:true,uncertain:true,billed:null,retryDelayMs:90000,requestId:'fixture-unsettled',
  });
});

test('a degraded video endpoint falls back to the public note text while preserving unsettled keys',async t=>{
  const calls=[];
  const app=await harness(t,{sourceMode:'okdata',dailyBudget:200000},providers(),{
    browserArchive:fixtureArchive,
    screenTitles:async titles=>titles.map(()=> 'keep'),
    backupClient:{
      async degraded(){return new Set(['xiaohongshu.videos.get']);},
      async request(capability,_args,max,key){
        calls.push([capability,max,key]);
        if (capability==='xiaohongshu.videos.get') throw Object.assign(new ServiceError('Okdata 暂时限流。',{retry:true}),{
          providerCode:'rate_limited',billed:0,retryDelayMs:60000,
        });
        return {payload:{type:'video',text:'杨浦的天池拉面'},billed:35000};
      },
    },
  });
  const cookie=await app.register('xhs-degraded-reader');
  const headers=await app.pair(cookie);
  const items=['664300e2000000001e03852a','664300e2000000001e03852b'].map(id=>({
    id,kind:'video',url:'https://www.xiaohongshu.com/explore/'+id,title:'杨浦的天池拉面',
  }));
  const {data:batch}=await app.call('/api/extension/import',{headers,body:{
    ...fakeBatch('degraded-xhs-notes'),platform:'xiaohongshu',items,
  }});
  const held=app.db.prepare('SELECT id FROM posts WHERE external_id=?').get(items[1].id).id;
  app.db.prepare(`INSERT INTO paid_calls(post_id,operation,uuid,reserved,created,outcome)
    VALUES (?,'xiaohongshu.videos.get:full','original-reserved-key',43000,?,'reserved')`).run(held,Date.now());
  await app.call('/api/imports/'+batch.id+'/resolve',{headers:{Cookie:cookie},body:{}});
  for(let n=0;n<35;n++) {
    await app.browserWorker.tick();
    await app.worker.tick();
    const {data}=await app.call('/api/state',{headers:{Cookie:cookie}});
    if (data.counts.done===1&&data.batches[0].materialSettlementWaiting===1) break;
    await new Promise(resolve=>setTimeout(resolve,10));
  }
  const {data}=await app.call('/api/state',{headers:{Cookie:cookie}});
  assert.equal(data.counts.done,1);
  assert.equal(data.batches[0].materialSettlementWaiting,1);
  assert.equal(data.places[0].sources[0].analysisMedia,'原帖文字');
  assert.deepEqual(calls.map(call=>call.slice(0,2)).sort(),[['xiaohongshu.notes.get',35000],['xiaohongshu.videos.get',43000]]);
  assert.equal(calls.find(call=>call[0]==='xiaohongshu.videos.get')[2],'original-reserved-key');
  assert.deepEqual({...app.db.prepare('SELECT uuid,outcome FROM paid_calls WHERE post_id=?').get(held)},
    {uuid:'original-reserved-key',outcome:'reserved'});
});

test('degraded video reservations reconcile one at a time and use an uncharged receipt without replaying it',async t=>{
  const receipts=[],calls=[];
  const app=await harness(t,{sourceMode:'okdata',dailyBudget:200000},providers(),{
    browserArchive:fixtureArchive,
    screenTitles:async titles=>titles.map(()=> 'keep'),
    backupClient:{
      async degraded(){return new Set(['xiaohongshu.videos.get']);},
      async receipt(requestId){
        receipts.push(requestId);
        return {capability:'xiaohongshu.videos.get',state:'released',billed:0,code:'fetch_failed'};
      },
      async request(capability){
        calls.push(capability);
        return {payload:{type:'video',text:'杨浦的天池拉面'},billed:35000};
      },
    },
  });
  const cookie=await app.register('xhs-reconcile-reader');
  const headers=await app.pair(cookie);
  const items=['664300e2000000001e03852a','664300e2000000001e03852b'].map(id=>({
    id,kind:'video',url:'https://www.xiaohongshu.com/explore/'+id,title:'杨浦的天池拉面',
  }));
  const {data:batch}=await app.call('/api/extension/import',{headers,body:{
    ...fakeBatch('reconcile-xhs-notes'),platform:'xiaohongshu',items,
  }});
  const insert=app.db.prepare(`INSERT INTO paid_calls(post_id,operation,uuid,reserved,created,outcome,last_error)
    VALUES (?,'xiaohongshu.videos.get:full',?,43000,?,'reserved',?)`);
  for (const {id} of app.db.prepare('SELECT id FROM posts').all()) {
    insert.run(id,'key-'+id,Date.now(),JSON.stringify({code:'settlement_unknown',count:1,requestId:'receipt-'+id}));
  }
  await app.call('/api/imports/'+batch.id+'/resolve',{headers:{Cookie:cookie},body:{}});
  for(let n=0;n<35;n++) {
    await app.browserWorker.tick();
    await app.worker.tick();
    const {data}=await app.call('/api/state',{headers:{Cookie:cookie}});
    if (data.counts.done===1&&data.batches[0].materialSettlementWaiting===1) break;
    await new Promise(resolve=>setTimeout(resolve,10));
  }
  const {data}=await app.call('/api/state',{headers:{Cookie:cookie}});
  assert.equal(data.counts.done,1);
  assert.equal(data.batches[0].materialSettlementWaiting,1);
  assert.equal(receipts.length,1);
  assert.deepEqual(calls,['xiaohongshu.notes.get']);
  assert.equal(app.db.prepare("SELECT count(*) AS n FROM paid_calls WHERE outcome='reserved'").get().n,1);
});

test('a failed video file request preserves successfully acquired detail and spaces out further media calls',async t=>{
  const calls=[];
  const app=await harness(t,{sourceMode:'okdata',dailyBudget:200000},providers(),{
    browserArchive:fixtureArchive,
    screenTitles:async titles=>titles.map(()=> 'keep'),
    backupClient:{async request(capability){
      calls.push(capability);
      if (capability==='xiaohongshu.videos.media.get') throw Object.assign(new ServiceError('平台侧取材失败。',{retry:true}),{
        providerCode:'fetch_failed',billed:0,uncertain:false,retryLimit:2,retryDelayMs:60000,
      });
      return {payload:{type:'video',text:'杨浦的天池拉面'},billed:43000};
    }},
  });
  const cookie=await app.register('xhs-media-failure-reader');
  const headers=await app.pair(cookie);
  const makeImport=async id=>{
    const {data:batch}=await app.call('/api/extension/import',{headers,body:{
      ...fakeBatch('media-failure-'+id),platform:'xiaohongshu',items:[{
        id,kind:'video',url:'https://www.xiaohongshu.com/explore/'+id,title:'杨浦的天池拉面',
      }],
    }});
    await app.call('/api/imports/'+batch.id+'/resolve',{headers:{Cookie:cookie},body:{}});
  };
  for (const [index,id] of ['664300e2000000001e03852a','664300e2000000001e03852b'].entries()) {
    await makeImport(id);
    for(let n=0;n<35&&app.db.prepare("SELECT count(*) AS n FROM posts WHERE state='done'").get().n<=index;n++) {
      await app.browserWorker.tick();
      await app.worker.tick();
      await new Promise(resolve=>setTimeout(resolve,10));
    }
  }
  const {data}=await app.call('/api/state',{headers:{Cookie:cookie}});
  assert.equal(data.counts.done,2);
  assert.deepEqual(calls,['xiaohongshu.videos.get','xiaohongshu.videos.media.get','xiaohongshu.videos.get']);
  assert.ok(data.places[0].sources.every(source=>source.analysisMedia==='原帖文字'));
  const failed=app.db.prepare("SELECT last_error FROM paid_calls WHERE operation LIKE 'xiaohongshu.videos.media.get%'").all();
  assert.equal(failed.length,1);
  assert.equal(JSON.parse(failed[0].last_error).code,'fetch_failed');
});

test('an unmatched POI finishes without restarting acquisition or recognition',async t=>{
  const calls={media:0,recognition:0,search:0,backup:0,transcribe:0};
  const alternative={...point,id:'B0000OTHER',name:'天池拉面(大学路店)'};
  const vendor=providers();
  vendor.qwen.extract=async ()=>{
    calls.recognition++;
    return [place];
  };
  vendor.amap.search=async()=>{calls.search++;return [];};
  const app=await harness(t,{dailyBudget:2000},vendor,{
    browserArchive:(...args)=>{calls.media++;return fixtureArchive(...args);},
    backupClient:{async request(){calls.backup++;throw new Error('unexpected backup');}},
    transcribe:async()=>{calls.transcribe++;return {state:'no-speech',text:''};},
    poiAgent:async mention=>{assert.equal(mention.name,place.name);return {selected:point,options:[point,alternative]};},
  });
  const cookie=await app.register('linear-pipeline');
  const headers=await app.pair(cookie);
  const batch={...fakeBatch('linear-batch-01'),captureOriginal:true};
  batch.items[0].url=batch.items[0].url.replace('/note/','/video/');
  const id=batch.items[0].id;
  const {data}=await app.call('/api/extension/import',{headers,body:batch});
  await app.call('/api/extension/capture',{headers,body:{batchId:data.id,id,platform:'douyin',snapshot:{
    kind:'video',caption:'小店探访',captionObserved:true,videos:['https://v1.douyinvod.com/film.mp4'],
  }}});
  for(let n=0;n<30&&app.db.prepare('SELECT state FROM posts WHERE external_id=?').get(id).state!=='done';n++) {
    await new Promise(resolve=>setTimeout(resolve,10));
  }
  assert.equal(app.db.prepare('SELECT state FROM posts WHERE external_id=?').get(id).state,'done');
  assert.equal(await app.worker.tick(),false);
  const state=(await app.call('/api/state',{headers:{Cookie:cookie}})).data;
  assert.deepEqual(state.review,[]);
  assert.deepEqual(state.unmatched.map(item=>[item.name,item.state,item.options.length]),[[place.name,'unmatched',0]]);
  assert.equal(state.places.length,0);
  const pending=state.unmatched[0];
  const retry='/api/unmatched/'+pending.id+'/retry';
  const other=await app.register('other-linear-pipeline');
  assert.equal((await app.call(retry,{headers:{Cookie:other},body:{}})).status,404);
  assert.deepEqual((await app.call(retry,{headers:{Cookie:cookie},body:{}})).data,{found:true,placeId:point.id});
  const recovered=(await app.call('/api/state',{headers:{Cookie:cookie}})).data;
  assert.equal(recovered.places[0].id,point.id);
  assert.equal(recovered.review[0].selected.id,point.id);
  assert.equal(recovered.unmatched.length,0);
  assert.equal((await app.call('/api/review/'+pending.id,{headers:{Cookie:cookie},body:{optionId:alternative.id}})).status,200);
  const switched=(await app.call('/api/state',{headers:{Cookie:cookie}})).data;
  assert.deepEqual(switched.places.map(item=>item.id),[alternative.id]);
  assert.equal(switched.review.length,0);
  assert.equal(switched.branchChoices[0].selected.id,alternative.id);
  assert.equal(switched.places[0].sources[0].branchChoice,pending.id);
  assert.equal((await app.call('/api/review/'+pending.id,{headers:{Cookie:other},body:{optionId:point.id}})).status,404);
  assert.equal((await app.call('/api/review/'+pending.id,{headers:{Cookie:cookie},body:{optionId:point.id}})).status,200);
  const switchedBack=(await app.call('/api/state',{headers:{Cookie:cookie}})).data;
  assert.deepEqual(switchedBack.places.map(item=>item.id),[point.id]);
  assert.equal(switchedBack.branchChoices[0].options.length,2);
  assert.equal(calls.recognition,1);
  assert.ok(calls.search>0);
  assert.deepEqual([calls.media,calls.backup,calls.transcribe],[1,0,0]);
  const next={...fakeBatch('linear-batch-02','7123456789012345679'),captureOriginal:true};
  const imported=await app.call('/api/extension/import',{headers,body:next});
  app.poiFallback.start();
  await app.call('/api/extension/capture',{headers,body:{batchId:imported.data.id,id:next.items[0].id,platform:'douyin',snapshot:{
    kind:'image',caption:'杨浦小店',captionObserved:true,expectedImages:1,images:['https://p3-pc-sign.douyinpic.com/photo.webp'],
  }}});
  for (let i=0;i<40&&app.db.prepare("SELECT count(*) AS n FROM sightings WHERE state='review'").get().n===0;i++) {
    await new Promise(resolve=>setTimeout(resolve,10));
  }
  const automated=(await app.call('/api/state',{headers:{Cookie:cookie}})).data;
  assert.equal(automated.review.length,1);
  assert.equal(automated.review[0].selected.id,point.id);
  assert.equal(automated.unmatched.length,0);
});

test('bulk POI retry queues only the current account’s unmatched records and skips duplicates',async t=>{
  const searches=[];
  const app=await harness(t,{},providers(),{poiAgent:async mention=>{
    searches.push(mention.name);
    if (mention.name==='历史漏配'&&searches.filter(name=>name===mention.name).length===1) {
      throw new ServiceError('高德搜索暂时限流。',{retry:true,status:429});
    }
    return {selected:point,options:[point]};
  }});
  const cookie=await app.register('bulk-poi-reader');
  const stranger=await app.register('other-bulk-poi-reader');
  const headers=await app.pair(cookie);
  const otherHeaders=await app.pair(stranger);
  async function importPost(headers,suffix) {
    const input=fakeBatch('bulk-poi-batch-'+suffix,'712345678901234567'+suffix);
    const {data}=await app.call('/api/extension/import',{headers,body:input});
    return {batch:data.id,id:app.db.prepare('SELECT id FROM posts WHERE external_id=?').get(input.items[0].id).id};
  }
  const active=await importPost(headers,0);
  const old=await importPost(headers,1);
  const other=await importPost(otherHeaders,2);
  assert.equal((await app.call('/api/imports/'+old.batch,{method:'DELETE',headers:{Cookie:cookie,Origin:'http://localhost:4317'}})).status,200);
  const insert=app.db.prepare(`INSERT INTO sightings(id,post_id,source_name,signals,state,selected,options,agent_pending)
    VALUES (?,?,?,'{}',?,?,?,?)`);
  insert.run('active',active.id,'当前漏配','unmatched',null,'[]',0);
  insert.run('historical',old.id,'历史漏配','unmatched',null,'[]',0);
  insert.run('auto',active.id,'自动补查','unmatched',null,'[]',1);
  insert.run('confirmed',active.id,'已匹配','confirmed',JSON.stringify(point),JSON.stringify([point]),0);
  insert.run('other',other.id,'其他账号漏配','unmatched',null,'[]',0);
  const endpoint='/api/unmatched/retry-all';
  assert.equal((await app.call(endpoint,{body:{}})).status,401);
  assert.equal((await app.call(endpoint,{headers:{Cookie:cookie,Origin:'https://example.test'},body:{}})).status,403);
  const queue=()=>app.call(endpoint,{headers:{Cookie:cookie},body:{}});
  const first=await queue();
  assert.equal(first.status,202);
  assert.deepEqual(first.data,{count:2,alreadyQueued:false});
  assert.deepEqual((await queue()).data,{count:0,alreadyQueued:true});
  const queued=(await app.call('/api/state',{headers:{Cookie:cookie}})).data.unmatched;
  assert.ok(queued.every(entry=>entry.agentPending));
  assert.deepEqual(queued.filter(entry=>entry.agentBulk).map(entry=>entry.id).sort(),['active','historical']);
  app.poiFallback.start();
  const retrying=(await app.call('/api/state',{headers:{Cookie:cookie}})).data.unmatched.find(entry=>entry.id==='historical');
  assert.equal(retrying.agentRetrying,true);
  assert.equal(retrying.agentBulk,true);
  app.db.prepare('UPDATE sightings SET agent_retry_at=0 WHERE id=?').run('historical');
  app.poiFallback.kick();
  for (let i=0;i<40&&app.db.prepare("SELECT count(*) AS n FROM sightings WHERE state='review'").get().n<3;i++) {
    await new Promise(resolve=>setTimeout(resolve,10));
  }
  const finished=(await app.call('/api/state',{headers:{Cookie:cookie}})).data;
  assert.equal(finished.review.length,3);
  assert.equal(finished.unmatched.length,0);
  assert.equal(app.db.prepare("SELECT state FROM sightings WHERE id='confirmed'").get().state,'confirmed');
  assert.equal(app.db.prepare("SELECT agent_pending FROM sightings WHERE id='other'").get().agent_pending,0);
  assert.deepEqual(new Set(searches),new Set(['当前漏配','历史漏配','自动补查']));
  assert.equal(searches.filter(name=>name==='历史漏配').length,2);
});

test('matching prefers nearby branches and accepts a same-city branch provisionally', () => {
  assert.equal(decide(place,[point]).state,'confirmed');
  const provisional=decide({...place,address:''},[point,{...point,id:'B0000OTHER',name:'天池拉面(新江湾城店)'}]);
  assert.equal(provisional.state,'review');
  assert.equal(provisional.selected.id,point.id);
  const inAnotherDistrict={...point,id:'B0000OTHER',name:'天池拉面(乍浦路店)',district:'虹口区',address:'乍浦路'};
  assert.equal(decide(place,[inAnotherDistrict]).state,'review');
  assert.equal(decide(place,[inAnotherDistrict,point]).selected.id,point.id);
  assert.equal(decide(place,[{...inAnotherDistrict,city:'北京'}]).state,'unmatched');
  assert.equal(decide({...place,name:'永发',address:''},[{...point,name:'永发五金装潢',dining:false}]).state,'unmatched');
  assert.equal(decide({...place,name:'梅果',address:''},[{...point,name:'Ameigo梅果(大学路店)'}]).state,'confirmed');
  assert.equal(decide({...place,name:'青年公社',address:''},[
    {...point,id:'A00000001',name:'青年公社·烤鸭(创智天地店)'},{...point,id:'A00000002',name:'小鸟青年公社'},
  ]).selected.id,'A00000001');
  assert.equal(decide({...place,name:'包家兄弟',city:'成都',district:'',address:'包家巷（门头招牌）'},[
    {...point,name:'包家兄弟牛肉饭店',city:'成都市',address:'包家巷81号'},
  ]).state,'confirmed');
});

test('restaurant rules accept short storefront names and known spelling variants',async()=>{
  for (const [name,city,storefront] of [
    ['七欣天香辣蟹','无锡','七欣天(无锡梅里古镇店)'],
    ['笨萝卜浏阳菜馆','长沙','笨罗卜浏阳菜馆(太平街店)'],
    ['笨萝卜','长沙','笨罗卜浏阳菜馆(太平街店)'],
  ]) {
    const mention={name,city};
    const expected={...point,name:storefront,city:city+'市'};
    const wrongCity={...expected,id:'B0000OTHER',city:'上海市'};
    const calls=[];
    const match=await resolveMention(mention,{
      async region(){return city;},
      async search(keyword,area,dining){calls.push([keyword,area,dining]);return [wrongCity,expected];},
    });
    assert.equal(match.state,'review');
    assert.equal(match.selected.name,storefront);
    assert.deepEqual(match.options.map(option=>option.id),[expected.id]);
    assert.deepEqual(calls,[[name,city,true]]);
  }
});

test('similar numbered aliases work with one open branch and retain nearby alternatives',async()=>{
  const mention={name:'紫泥365',city:'大同'};
  const branches=[
    {...point,id:'B0FFHOUH3W',name:'紫泥369粗粮季(四牌楼店)',city:'大同市',address:'四牌楼西北角'},
    {...point,id:'B0IAFCACX2',name:'紫泥369粗粮季(西环路店)',city:'大同市',address:'西环路13号'},
    {...point,id:'B0FFHDZ18U',name:'紫泥369粗粮季(南环店)(装修中)',city:'大同市',address:'南环路1号'},
  ];
  const unrelated={...point,name:'纪和365家宴',city:'大同市'};
  const calls=[];
  const provider=hits=>({
    async region(){return '大同';},
    async search(name){calls.push(name);return name===mention.name?hits:[branches[2],branches[0],branches[1]];},
  });
  const match=await resolveMention(mention,provider([...branches,unrelated]));
  assert.equal(match.state,'review');
  assert.equal(match.selected.id,branches[0].id);
  assert.deepEqual(match.options.map(option=>option.id),[branches[0].id,branches[1].id]);
  assert.equal(calls.filter(name=>name==='紫泥369粗粮季').length,1);
  assert.equal((await resolveMention(mention,provider([branches[0],branches[2],unrelated]))).selected.id,branches[0].id);
  const competitor={...point,id:'B0COMPETE0',name:'紫泥366粗粮季(迎宾店)',city:'大同市'};
  assert.ok((await resolveMention(mention,provider([...branches,competitor]))).options.some(option=>option.id===competitor.id));
  assert.equal(decide(mention,[{...branches[0],name:'紫泥3650粗粮季'}]).state,'unmatched');
});

test('a live restaurant at the same street number can be selected provisionally under a different name',async()=>{
  const old={name:'元盛楼',city:'北京',district:'朝阳区',branch:'亚运村店',address:'北京市朝阳区安慧北里雅园1号楼底'};
  const current={...point,id:'B0FFG734TB',name:'西部黄河情兰州牛肉面',city:'北京市',district:'朝阳区',
    address:'安慧北里雅园1号',businessArea:'亚运村'};
  const tenants=[current,{...current,id:'B0OTHER001',name:'某面馆',address:'安慧北里雅园11号'},
    {...current,id:'B0OTHER002',name:'元胜楼西域美食',address:'黄村东大街1号',district:'大兴区',lat:current.lat+.2}];
  const result=await resolveMention(old,{
    async region(){return '110105';},
    async search(){return tenants;},
  });
  assert.equal(result.state,'review');
  assert.equal(result.selected.id,current.id);
  assert.equal(result.selected.matchKind,'address');
  assert.deepEqual(result.options.map(candidate=>candidate.id),[current.id]);
  assert.equal(decide({...old,name:current.name,address:''},[current]).selected.strongHint,true);
});

test('same-city nickname variants match and shared generic cuisine words alone cannot match',()=>{
  const original={name:'亮涛轩',city:'北京',district:'朝阳区'};
  const variant={...point,name:'亮陶轩河州牛肉面(十里河店)',city:'北京市',district:'朝阳区'};
  assert.equal(decide(original,[variant]).selected.id,variant.id);
  assert.equal(decide({name:'望京牛拉',city:'北京'},[{...variant,name:'马艾萨·将台路牛拉'}]).state,'unmatched');
  assert.equal(decide({name:'牛肉面',city:'北京'},[variant]).state,'unmatched');
});

test('traditional storefront names are matched after trying unfiltered keyword search',async()=>{
  const restaurant={...point,name:'大無限和食·拉面·燒鳥(建外环宇荟店)',city:'北京市'};
  const calls=[];
  const match=await resolveMention({name:'大无限',city:'北京',aliases:['DAI MU GEN']},{
    async region(){return '北京';},
    async search(name,area,dining) {
      calls.push([name,area,dining]);
      return !dining?[restaurant]:[];
    },
  });
  assert.equal(match.selected.name,restaurant.name);
  assert.deepEqual(calls.at(-1),['大无限','北京',false]);
});

test('a speech qualifier can be dropped when the original search identifies one same-city restaurant',async()=>{
  const original={name:'天宝味道',city:'长沙',evidence:'口播：长沙好吃的海鲜店，天宝味道可以，但是比较贵'};
  const restaurant={...point,name:'天宝兄弟(长沙汇景城店)',city:'长沙市'};
  const provider=hits=>({
    async region(){return '长沙';},
    async search(){return hits;},
  });
  assert.equal((await resolveMention(original,provider([restaurant]))).selected.name,restaurant.name);
  assert.equal((await resolveMention({...original,evidence:'招牌写着天宝味道'},provider([restaurant]))).state,'unmatched');
  assert.equal((await resolveMention(original,provider([restaurant,{...restaurant,id:'B0OTHER007',name:'天宝海鲜'}]))).state,'unmatched');
});

test('a renamed mall anchors nearby search and remains a landmark if the restaurant is missing',async()=>{
  const mention={name:'潮家巷',city:'北京',address:'颐堤港',branch:'颐堤港店'};
  const mall={...point,id:'B000A8W0JV',name:'北京太古坊',city:'北京市',mall:true,dining:false};
  const neighbors=['咖啡','超市'].map((name,index)=>({...point,id:'B0000NEIG'+index,name:name+'(颐堤港店)',city:'北京市'}));
  const provider=hits=>({
    async region(){return '北京';},
    async search(name){return name==='颐堤港'?[mall,...neighbors]:[];},
    async nearby(name,landmark){assert.equal(name,'潮家巷');assert.equal(landmark.id,mall.id);return hits;},
  });
  const unmatched=await resolveMention(mention,provider(neighbors));
  assert.equal(unmatched.state,'unmatched');
  assert.equal(unmatched.selected,null);
  assert.deepEqual(unmatched.options,[{...mall,landmark:true}]);
  const restaurant={...point,name:'潮家巷(太古坊店)',city:'北京市'};
  assert.equal((await resolveMention(mention,provider([restaurant]))).selected.id,restaurant.id);
});

test('simultaneous identical AMap searches share a request and recover from quota frequency errors',async()=>{
  let attempts=0;
  const amap=amapClient('test',async url=>{
    attempts++;
    assert.equal(new URL(url).searchParams.get('keywords'),'天池拉面');
    if (attempts===1) return Response.json({status:'0',infocode:'10021'});
    return Response.json({status:'1',pois:[{id:point.id,name:point.name,typecode:'060100',
      type:'购物服务;专卖店;专营店|餐饮服务;中餐厅;中餐厅',location:`${point.lng},${point.lat}`}]});
  });
  const search=()=>amap.search('天池拉面','上海',true);
  const [first,second]=await Promise.all([search(),search()]);
  assert.equal(first[0].id,point.id);
  assert.equal(first[0].dining,true);
  assert.deepEqual(first,second);
  assert.deepEqual(first,await search());
  assert.equal(attempts,2);
});

test('POI Agent keeps the best open high-confidence brand match when the branch is unspecified',async()=>{
  const coffee={...point,id:'B00000009',name:'Grid Coffee(前门店)',city:'北京市',district:'东城区'};
  let turns=0;
  const agent=poiAgent({key:'test',base:'https://api.example.test',model:'qwen3.8-flash'},{
    async region(){return '北京';},
    async search(keyword,location){
      assert.equal(keyword,'Grid Coffee');assert.equal(location,'北京');
      return [{...coffee,id:'B00000001',name:'Grid Coffee(暂停营业)'},coffee];
    },
  },async(_url,request)=>{
    turns++;
    const payload=JSON.parse(request.body);
    if (turns===1) return Response.json({choices:[{message:{tool_calls:[{
      id:'search-1',type:'function',function:{name:'search_amap',arguments:'{"keyword":"Grid Coffee"}'},
    }]}}]});
    const output=JSON.parse(payload.messages.find(message=>message.role==='tool').content);
    assert.deepEqual(output.map(item=>item.id),[coffee.id]);
    return Response.json({choices:[{message:{content:'{"poiId":null}'}}]});
  });
  const result=await agent({name:'Grid Coffee',city:'北京'});
  assert.equal(result.selected.id,coffee.id);
  assert.equal(result.options.length,1);
});

test('POI Agent searches a traditional storefront without the category filter and deduplicates searches within its budget',async()=>{
  const restaurant={...point,name:'大無限和食·拉面·燒鳥(建外环宇荟店)',city:'北京市'};
  const otherBranch={...restaurant,id:'B0OTHER009',name:'大無限和食·拉面·燒鳥(另一家店)'};
  const queries=[];
  let rounds=0;
  const agent=poiAgent({key:'test',base:'https://api.example.test',model:'qwen3.8-flash'},{
    async region(){return '北京';},
    async search(name,city,dining) {
      queries.push([name,city,dining]);
      return name==='大無限'&&!dining?[restaurant,otherBranch]:[];
    },
  },async(_url,request)=>{
    const payload=JSON.parse(request.body);
    if (++rounds===1) {
      const input=JSON.parse(payload.messages[1].content);
      assert.equal(input.initialSearch.keyword,'大無限');
      assert.equal(input.initialSearch.category,'all');
      assert.equal(input.initialSearch.points[0].id,restaurant.id);
      assert.ok(input.searchTerms.some(term=>term.keyword==='DAI MU GEN'));
      const keywords=['大 無 限','大无限','DAI MU GEN','大無限 国贸','大無限 拉面','大無限 国贸店'];
      const tool_calls=keywords.map((keyword,index)=>({id:String(index),type:'function',
        function:{name:'search_amap',arguments:JSON.stringify({keyword,category:'all'})}}));
      return Response.json({choices:[{message:{tool_calls}}]});
    }
    assert.equal(payload.tools,undefined);
    return Response.json({choices:[{message:{content:'{"poiId":null}'}}]});
  });
  const result=await agent({name:'大无限',city:'北京',aliases:['DAI MU GEN']});
  assert.equal(result.selected.name,restaurant.name);
  assert.deepEqual(queries,[['大無限','北京',false],['大无限','北京',false],
    ['DAI MU GEN','北京',false],['大無限 国贸','北京',false]]);
});

test('POI Agent stops at a unique source-supported spoken abbreviation and ignores unrelated hits',async()=>{
  const restaurant={...point,id:'B0HA2UQGLL',name:'天宝兄弟(长沙汇景城店)',city:'长沙市'};
  const unrelated={...point,id:'B0OTHER008',name:'三毛烧烤',city:'长沙市'};
  const queries=[];
  const agent=poiAgent({key:'test',base:'https://api.example.test',model:'qwen3.8-flash'},{
    async region(){return '长沙';},
    async search(name,city,dining){queries.push([name,city,dining]);return [unrelated,restaurant];},
  },async()=>assert.fail('A unique source-supported result should not need another round'));
  const result=await agent({name:'天宝味道',city:'长沙',evidence:'口播：天宝味道可以，不过比较贵'});
  assert.deepEqual(queries,[['天宝','长沙',true]]);
  assert.equal(result.selected.id,restaurant.id);
  assert.deepEqual(result.options.map(option=>option.id),[restaurant.id]);
});

test('map view and coordinate endpoints require a session and validate inputs',async t=>{
  const vendors=providers();
  const viewport={lng:116.48,lat:39.99,zoom:14,width:640,height:480};
  vendors.amap.mapViewport=async view=>{
    assert.deepEqual(view,viewport);
    return new Response(Uint8Array.of(137,80,78,71),{headers:{'Content-Type':'image/png'}});
  };
  vendors.amap.mapLocation=async coordinates=>{
    assert.deepEqual(coordinates,{lng:116.48,lat:39.99});
    return {lng:116.485,lat:39.991};
  };
  const app=await harness(t,{},vendors);
  const endpoint='/api/map/viewport?'+new URLSearchParams(viewport);
  assert.equal((await app.call(endpoint)).status,401);
  const headers={Cookie:await app.register('map-view-user')};
  assert.equal((await app.call(endpoint,{headers})).status,200);
  assert.equal((await app.call(endpoint.replace('width=640','width=4096'),{headers})).status,400);
  assert.equal((await app.call('/api/map/viewport?zoom=0',{headers})).status,400);
  assert.equal((await app.call('/api/map/location',{headers,body:{lng:116,lat:999}})).status,400);
  const location=await app.call('/api/map/location',{headers,body:{lng:viewport.lng,lat:viewport.lat}});
  assert.deepEqual(location.data,{lng:116.485,lat:39.991});
});

test('only the public JS map key reaches signed-in clients and the SDK proxy rejects other requests',async t=>{
  const amapJs={key:'map-browser-key',code:'server-only-code'};
  const app=await harness(t,{amapJs});
  assert.equal((await app.call('/api/session')).data.amapJsKey,undefined);
  const endpoint='/_AMapService/v3/log/init';
  assert.equal((await app.call(endpoint+'?key=map-browser-key&callback=jsonp_1_2_')).status,401);
  const headers={Cookie:await app.register('js-map-view-user')};
  const settings=(await app.call('/api/session',{headers})).data;
  assert.equal(settings.amapJsKey,amapJs.key);
  assert.ok(!JSON.stringify(settings).includes(amapJs.code));
  assert.equal((await app.call(endpoint+'?key=other-key&callback=jsonp_1_2_',{headers})).status,400);
  assert.equal((await app.call(endpoint+'?key=map-browser-key&callback=unexpected',{headers})).status,400);
  assert.equal((await app.call('/_AMapService/v5/place/text',{headers})).status,404);
});

test('the live map requests AMap images at the zoom matching the browser projection',async()=>{
  let requests=0;
  const amap=amapClient('test',async url=>{
    requests++;
    const {pathname,searchParams}=new URL(url);
    assert.equal(pathname,'/v3/staticmap');
    assert.equal(searchParams.get('zoom'),'13');
    assert.equal(searchParams.get('size'),'640*480');
    assert.equal(searchParams.get('markers'),null);
    return new Response(Uint8Array.of(137,80,78,71),{headers:{'content-type':'image/png'}});
  });
  const image=await amap.mapViewport({zoom:14,width:640,height:480,lng:116.48,lat:39.99});
  assert.ok(image);
  const controller=new AbortController();
  const abandoned=amap.mapViewport({zoom:15,width:640,height:480,lng:116.48,lat:39.99},controller.signal);
  controller.abort();
  await assert.rejects(abandoned,{name:'AbortError'});
  assert.equal(requests,1);
});
