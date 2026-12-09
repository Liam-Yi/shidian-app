const MATERIAL_ALARM='shidian-original-material';
const stateKey='materialQueue';
const jobTimeout=15500;
let working=false;
let writes=Promise.resolve();

function mutateQueue(update) {
  const write=writes.then(async()=>{
    const store=await chrome.storage.local.get(stateKey);
    const jobs=Array.isArray(store[stateKey])?store[stateKey]:[];
    const next=update(jobs);
    await chrome.storage.local.set({[stateKey]:next});
    return next;
  });
  writes=write.catch(()=>{});
  return write;
}

async function scheduleOriginalJobs(username,batchId,jobs) {
  if (!Array.isArray(jobs)||!jobs.length) return;
  await mutateQueue(list=>{
    const keys=new Set(list.map(item=>[item.owner,item.platform,item.id].join('/')));
    for (const job of jobs) {
      const key=[username,job.platform,job.id].join('/');
      if (!keys.has(key)) { list.push({...job,owner:username,batchId,attempts:0});keys.add(key); }
    }
    return list;
  });
  if (!await chrome.alarms.get(MATERIAL_ALARM)) await chrome.alarms.create(MATERIAL_ALARM,{periodInMinutes:0.5});
  runOriginalJobs();
}

async function waitForTab(id) {
  await new Promise(resolve=>{
    let timer;
    const finish=()=>{
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.tabs.onRemoved.removeListener(onRemoved);
      resolve();
    };
    const onUpdated=(tab,change)=>{if(tab===id&&change.status==='complete')finish();};
    const onRemoved=tab=>{if(tab===id)finish();};
    timer=setTimeout(finish,jobTimeout);
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.onRemoved.addListener(onRemoved);
    chrome.tabs.get(id).then(tab=>{if(tab.status==='complete')finish();},finish);
  });
}

async function readOriginal(job) {
  const host=job.platform==='douyin'?'www.douyin.com':'www.xiaohongshu.com';
  const allowedOrigin='https://'+host+'/*';
  if (!await chrome.permissions.contains({origins:[allowedOrigin]})) return {reason:'permission'};
  let url;
  try {
    url=new URL(job.viewUrl || job.url);
    if (url.origin!=='https://'+host||url.pathname.split('/').filter(Boolean).at(-1)!==job.id) return {reason:'wrong_post'};
  } catch { return {reason:'wrong_post'}; }
  let tab;
  try {
    tab=await chrome.tabs.create({url:url.href,active:false});
    await waitForTab(tab.id);
    const loaded=await chrome.tabs.get(tab.id);
    if (!loaded.url || new URL(loaded.url).origin!==url.origin) return {reason:'wrong_post'};
    await chrome.scripting.executeScript({target:{tabId:tab.id},files:['detail.js']});
    const [entry]=await chrome.scripting.executeScript({
      target:{tabId:tab.id},args:[job],func:item=>globalThis.shidianReadDetail(item),
    });
    return entry?.result || {reason:'unavailable'};
  } catch { return {reason:'unavailable'}; }
  finally {
    if (tab?.id!==undefined) {
      try { const current=await chrome.tabs.get(tab.id); if(!current.active) await chrome.tabs.remove(tab.id); } catch { /* already closed */ }
    }
  }
}

async function runOriginalJobs() {
  if (working) return;
  working=true;
  try {
    if (!globalThis.SHIDIAN_BROWSER_CAPTURE) {
      await mutateQueue(()=>[]);
      await chrome.alarms.clear(MATERIAL_ALARM);
      return;
    }
    const until=Date.now()+25000;
    for(let i=0;i<4&&Date.now()<until;i++) {
      const device=await getDevice();
      if (!device?.token) { await chrome.alarms.clear(MATERIAL_ALARM); return; }
      const queue=(await chrome.storage.local.get(stateKey))[stateKey] || [];
      const job=queue.find(item=>item.owner===device.username);
      if (!job) { await chrome.alarms.clear(MATERIAL_ALARM); return; }
      const isJob=item=>item.owner===job.owner&&item.batchId===job.batchId&&item.id===job.id&&item.platform===job.platform;
      const snapshot=await readOriginal(job);
      try {
        const response=await fetch(origin+'/api/extension/capture',{
          method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+device.token},
          body:JSON.stringify({batchId:job.batchId,platform:job.platform,id:job.id,snapshot}),signal:AbortSignal.timeout(10000),
        });
        if (response.status===401) {
          if ((await getDevice())?.token===device.token) await chrome.storage.local.remove('device');
          return;
        }
        if (!response.ok&&response.status>=500) throw new Error('server');
        await mutateQueue(items=>items.filter(item=>!isJob(item)));
      } catch {
        await mutateQueue(items=>{
          const remaining=items.filter(item=>!isJob(item));
          if (job.attempts<3) remaining.push({...job,attempts:job.attempts+1});
          return remaining;
        });
        return;
      }
    }
  } finally {
    working=false;
  }
}
chrome.alarms.onAlarm.addListener(alarm=>{if(alarm.name===MATERIAL_ALARM)runOriginalJobs().catch(()=>{});});
chrome.runtime.onStartup.addListener(async()=>{
  if (((await chrome.storage.local.get(stateKey))[stateKey]||[]).length) {
    await chrome.alarms.create(MATERIAL_ALARM,{periodInMinutes:0.5});
    runOriginalJobs().catch(()=>{});
  }
});
