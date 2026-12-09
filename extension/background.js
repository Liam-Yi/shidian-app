importScripts('app-origin.js','material-runner.js');
const origin = globalThis.SHIDIAN_ORIGIN;
const domains = ['www.douyin.com','www.xiaohongshu.com'];
const getDevice = async () => (await chrome.storage.local.get('device')).device;

async function resumeBatch(device,batchId,platform) {
  const response=await fetch(origin+'/api/extension/resume',{
    method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+device.token},
    body:JSON.stringify({batchId,platform}),signal:AbortSignal.timeout(12000),
  });
  const result=await response.json();
  if (!response.ok) return {ok:false,message:result.error};
  await scheduleOriginalJobs(device.username,result.id,result.jobs);
  return {ok:true,count:result.jobs.length};
}

chrome.action.onClicked.addListener(async tab => {
  const host = tab.url ? new URL(tab.url).hostname : '';
  if (!domains.includes(host)) {
    await chrome.tabs.create({ url:origin + '/#import' });
    return;
  }
  const permission=globalThis.SHIDIAN_BROWSER_CAPTURE&&chrome.permissions.request({origins:['https://'+host+'/*']}).catch(()=>false);
  const device=await getDevice();
  if (!device?.token) {
    await chrome.tabs.create({ url:origin + '/#import' });
    return;
  }
  const granted=await permission;
  try {
    await chrome.action.setBadgeText({ tabId:tab.id,text:'' });
    const platform=host==='www.douyin.com'?'douyin':'xiaohongshu';
    const {resumeIntents={}}=await chrome.storage.local.get('resumeIntents');
    const request=resumeIntents[platform];
    if (globalThis.SHIDIAN_BROWSER_CAPTURE&&request?.owner===device.username) {
      if (!granted) return;
      const result=await resumeBatch(device,request.batchId,platform);
      const latest=(await chrome.storage.local.get('resumeIntents')).resumeIntents||{};
      if (latest[platform]?.batchId===request.batchId) {
        delete latest[platform];
        await chrome.storage.local.set({resumeIntents:latest});
      }
      await chrome.action.setBadgeText({tabId:tab.id,text:result.ok?'✓':'!'});
      await chrome.action.setTitle({tabId:tab.id,title:result.ok?`已安排 ${result.count} 条收藏取材`:result.message});
      return;
    }
    await chrome.scripting.executeScript({ target:{tabId:tab.id},files:['collector.js'] });
  } catch {
    await chrome.action.setBadgeBackgroundColor({tabId:tab.id,color:'#984600'});
    await chrome.action.setBadgeText({tabId:tab.id,text:'!'});
    await chrome.action.setTitle({tabId:tab.id,title:'无法开始同步。刷新网页后再试。'});
  }
});

async function fromApp(message) {
  if (message.action==='options') {
    await chrome.runtime.openOptionsPage();
    return {ok:true};
  }
  if (message.action==='resume'&&/^[0-9a-f-]{36}$/.test(message.batchId||'')&&
    ['douyin','xiaohongshu'].includes(message.platform)) {
    const device=await getDevice();
    if (!device?.token||device.username!==message.username) return {ok:false,message:'请先连接当前账号的拾店插件。'};
    const host=message.platform==='douyin'?'www.douyin.com':'www.xiaohongshu.com';
    if (await chrome.permissions.contains({origins:['https://'+host+'/*']})) {
      return resumeBatch(device,message.batchId,message.platform);
    }
    const {resumeIntents={}}=await chrome.storage.local.get('resumeIntents');
    await chrome.storage.local.set({resumeIntents:{
      ...resumeIntents,[message.platform]:{owner:device.username,batchId:message.batchId},
    }});
    return {ok:true,needsPermission:true};
  }
  if (message.action === 'ping') {
    const device = await getDevice();
    if (!device?.token) return { ok:true, connected:false, deviceId:chrome.runtime.id };
    try {
      const response = await fetch(origin + '/api/extension/pair', {
        method:'GET',headers:{Authorization:'Bearer ' + device.token},signal:AbortSignal.timeout(5000),
      });
      if (response.ok) return { ok:true, connected:true, username:device.username, deviceId:chrome.runtime.id };
      if (response.status === 401) await chrome.storage.local.remove('device');
    } catch { return { ok:true, connected:false, deviceId:chrome.runtime.id }; }
    return { ok:true, connected:false, deviceId:chrome.runtime.id };
  }
  if (message.action === 'disconnect') {
    await chrome.storage.local.remove('device');
    return { ok:true, connected:false };
  }
  if (message.action === 'connect' && /^[A-Za-z0-9_-]{43}$/.test(message.token || '') &&
    typeof message.username === 'string') {
    const response = await fetch(origin + '/api/extension/pair', {
      method:'GET',headers:{Authorization:'Bearer ' + message.token},signal:AbortSignal.timeout(5000),
    });
    if (!response.ok) return { ok:false };
    const { username } = await response.json();
    if (username !== message.username) return { ok:false };
    await chrome.storage.local.set({ device:{ token:message.token,username } });
    if (((await chrome.storage.local.get(stateKey))[stateKey]||[]).some(job=>job.owner===username)) {
      await chrome.alarms.create(MATERIAL_ALARM,{periodInMinutes:0.5});
      runOriginalJobs().catch(()=>{});
    }
    return { ok:true, connected:true, username };
  }
  return { ok:false };
}

async function syncBatch(message, sender) {
  const device = await getDevice();
  if (!device?.token) return { ok:false, message:'先回拾店登录并连接插件。' };
  try {
    const url=new URL(sender.url);
    const captureOriginal=await chrome.permissions.contains({origins:[url.origin+'/*']});
    const response = await fetch(origin + '/api/extension/import', {
      method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer ' + device.token},
      body:JSON.stringify({...message.batch,captureOriginal}),signal:AbortSignal.timeout(22000),
    });
    const result = await response.json();
    if (!response.ok) {
      if (response.status === 401) await chrome.storage.local.remove('device');
      return { ok:false, message:result.error };
    }
    try { await scheduleOriginalJobs(device.username,result.id,result.jobs); }
    catch { return {ok:false,message:'索引已保存。请重试，继续提交原帖读取任务。'}; }
    await chrome.action.setBadgeBackgroundColor({tabId:sender.tab.id,color:'#267455'});
    await chrome.action.setBadgeText({tabId:sender.tab.id,text:'✓'});
    return { ok:true,count:result.count,originalCount:result.jobs?.length || 0,
      manualStart:result.manualStart,paused:result.paused,home:origin + '/#activity' };
  } catch { return { ok:false,message:'连不上拾店，可以重试或保存本次索引。' }; }
}

chrome.runtime.onMessage.addListener((message,sender,respond) => {
  if (sender.id !== chrome.runtime.id || !sender.url) return false;
  const url = new URL(sender.url);
  if (message?.channel === 'app' && url.origin === origin) {
    fromApp(message).then(respond,() => respond({ok:false}));
    return true;
  }
  if (!sender.tab || !domains.includes(url.hostname) || url.protocol !== 'https:') return false;
  if (message?.type === 'open-collection-settings') {
    chrome.runtime.openOptionsPage().then(()=>respond({ok:true}),()=>respond({ok:false}));
    return true;
  }
  if (message?.type === 'sync-collection') {
    const platform = url.hostname === 'www.douyin.com' ? 'douyin' : 'xiaohongshu';
    if (message.batch?.platform !== platform) return false;
    if (message.batch?.source==='author') {
      const expected=platform==='douyin'?'/user/':'/user/profile/';
      if (url.pathname.replace(/\/$/,'')!==expected+message.batch.author?.id) return false;
    }
    syncBatch(message,sender).then(respond,() => respond({ok:false}));
    return true;
  }
  if (message?.type === 'save-collection' &&
    /^poi-(xiaohongshu|douyin)-(saved|liked)-[\dTZ-]+\.json$/.test(message.filename) &&
    typeof message.data === 'string') {
    chrome.downloads.download({
      url:'data:application/json;charset=utf-8,' + encodeURIComponent(message.data),
      filename:message.filename,conflictAction:'uniquify',
    }).then(() => respond({ok:true}),() => respond({ok:false}));
    return true;
  }
  return false;
});
