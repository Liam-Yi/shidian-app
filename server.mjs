import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { readFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { Pool } from 'undici';
import { database, hashSecret, secret, hashPassword, checkPassword, beginSession, saveBatch, deleteBatch, userState, updateReview, unmatchedMention, queueUnmatchedForRetry, recoverInterruptedWork, transaction } from './db.mjs';
import { makeProcessor } from './pipeline.mjs';
import { amapClient, pooledQwenFetch, qwenClient } from './vendors.mjs';
import { speechEngine } from './speech.mjs';
import { okdataBackup,okdataClient } from './okdata.mjs';
import { acceptBrowserCapture,browserArchiveWorker,browserJobs,scheduleBrowserCapture,scheduleServerResolution } from './browser-media.mjs';
import { resolvePublicPost } from './server-resolver.mjs';
import { foodScreeningWorker, qwenScreenClient } from './food-screening.mjs';
import { buildExtension } from './scripts/pack-extension.mjs';
import { poiAgent,poiFallbackWorker } from './poi-agent.mjs';
import { resolveMention } from './match.mjs';
import { createMobileAccess, mobileConfig, mobileFiles, mobileMapState } from './mobile.mjs';

const staticFiles = new Map([
  ...mobileFiles,
  ['/install-ios', ['web/mobile/install.html','text/html;charset=utf-8']],
  ['/mobile/install.js', ['web/mobile/install.js','text/javascript;charset=utf-8']],
  ['/', ['web/index.html','text/html;charset=utf-8']],
  ['/app.js',['web/app.js','text/javascript;charset=utf-8']],
  ['/collection-map.js',['web/collection-map.js','text/javascript;charset=utf-8']],
  ['/amap-map.js',['web/amap-map.js','text/javascript;charset=utf-8']],
  ['/map-interactions.js',['web/map-interactions.js','text/javascript;charset=utf-8']],
  ['/vendor/leaflet.js',['node_modules/leaflet/dist/leaflet-src.esm.js','text/javascript;charset=utf-8']],
  ['/vendor/leaflet.css',['node_modules/leaflet/dist/leaflet.css','text/css;charset=utf-8']],
  ['/styles.css',['web/styles.css','text/css;charset=utf-8']],
  ['/logo.png',['extension/icon48.png','image/png']],
]);
const demoPath = new URL('./demo.json',import.meta.url);
const MAX_BODY = 7 * 1024 ** 2;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const family = new Set(['douyin','xiaohongshu']);
const sessionCookie = 'shidian_session';

class HttpError extends Error {
  constructor(status,message) { super(message); this.status=status; }
}
const sessionDays = 30;
const clean = (value,max) => typeof value === 'string' ? value.trim().slice(0,max) : '';
const inRange=(value,min,max)=>Number.isFinite(value)&&value>=min&&value<=max;
const validMapPoint=({lng,lat})=>inRange(lng,-180,180)&&inRange(lat,-85,85);
const amapJsLogUrl='https://restapi.amap.com/v3/log/init';
const amapJsProxy=new Pool(new URL(amapJsLogUrl).origin,{connections:2,connect:{family:4}});
const avatarHosts=['xhscdn.com','douyinpic.com','douyincdn.com','douyinstatic.com','byteimg.com'];

export function configFromEnv(env = process.env) {
  const port = Number(env.PORT || 4317);
  const origin = new URL(env.PUBLIC_ORIGIN || 'http://localhost:' + port).origin;
  const root = resolve(env.DATA_DIR || fileURLToPath(new URL('./.data',import.meta.url)));
  const key = env.DASHSCOPE_API_KEY || '';
  const base = env.DASHSCOPE_BASE_URL || 'https://dashscope.aliyuncs.com/compatible-mode/v1';
  const qwenAllowed = Boolean(key && !key.startsWith('sk-sp-') && !/token-plan|coding\.dashscope/i.test(base));
  const rawBudget=Number(env.OKDATA_DAILY_MAX_USD||0);
  const storeUrl = /^https:\/\/(?:chromewebstore\.google\.com|microsoftedge\.microsoft\.com)\//.test(env.EXTENSION_STORE_URL || '')
    ? env.EXTENSION_STORE_URL : '';
  return { host:env.HOST || '127.0.0.1', port, origin, mobile:mobileConfig(env), path:join(root,'shidian.sqlite'),
    archive:join(root,'media'),
    dailyBudget:Number.isFinite(rawBudget)&&rawBudget>0?Math.round(rawBudget*1e6):0,
    inviteHash:env.SHIDIAN_TRIAL_INVITE?hashSecret(env.SHIDIAN_TRIAL_INVITE):null,
    speech:{python:env.SHIDIAN_ASR_PYTHON||'python3',model:env.SHIDIAN_ASR_MODEL ? resolve(env.SHIDIAN_ASR_MODEL) : ''},
    storeUrl, extensionId:env.EXTENSION_ID || '',
    qwenAllowed, demoEnabled:env.DEMO_ENABLED === '1' || (env.DEMO_ENABLED !== '0' && /^https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?$/.test(origin)),
    live:env.LIVE_ANALYSIS === '1',
    amapJs:env.AMAP_JS_KEY&&env.AMAP_JS_SECURITY_CODE?{key:env.AMAP_JS_KEY,code:env.AMAP_JS_SECURITY_CODE}:null,
    paused:env.SHIDIAN_PAUSED==='1',
    sourceMode:['browser','server'].includes(env.SHIDIAN_RESOLVER_MODE)?env.SHIDIAN_RESOLVER_MODE:'okdata',
    keys:{okdata:env.OKDATA_API_KEY,amap:env.AMAP_WEB_KEY,qwen:key,base,model:env.QWEN_MODEL || 'qwen3.8-flash'},
  };
}

function setHeaders(res, amapJs) {
  res.setHeader('X-Content-Type-Options','nosniff');
  res.setHeader('Referrer-Policy',amapJs?'strict-origin-when-cross-origin':'no-referrer');
  res.setHeader('X-Frame-Options','DENY');
  res.setHeader('Permissions-Policy','camera=(), microphone=(), geolocation=(self)');
  res.setHeader('Content-Security-Policy', [
    "default-src 'none'", "form-action 'self'", "frame-ancestors 'none'", "base-uri 'none'", "font-src 'self'", "manifest-src 'self'",
    // The JS API renderer compiles its WebGL module at runtime.
    "script-src 'self'"+(amapJs?" 'unsafe-eval' https://webapi.amap.com https://jsapi-service.amap.com blob:":''),
    "style-src 'self'"+(amapJs?" 'unsafe-inline'":''),
    "img-src 'self' data: blob: "+avatarHosts.map(host=>'https://*.'+host).join(' ')+(amapJs?' https://webapi.amap.com https://*.amap.com https://*.is.autonavi.com':''),
    "connect-src 'self'"+(amapJs?' https://*.amap.com':''),
    ...(amapJs?["worker-src blob:"]:[]),
  ].join('; '));
}

function send(res,status,value) {
  res.writeHead(status,{ 'Content-Type':'application/json;charset=utf-8','Cache-Control':'no-store' });
  res.end(JSON.stringify(value));
}

async function body(req, limit = 16384) {
  if (!req.headers['content-type']?.toLowerCase().startsWith('application/json')) throw new HttpError(415,'需要 JSON 请求。');
  if (Number(req.headers['content-length']) > limit) throw new HttpError(413,'本次同步的内容太大。');
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new HttpError(413,'本次同步的内容太大。');
    chunks.push(chunk);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
    return value;
  } catch { throw new HttpError(400,'请求内容格式不对。'); }
}

function sanitizeBatch(data) {
  if (data.schemaVersion !== 1 || !family.has(data.platform) || !Array.isArray(data.items) ||
    data.items.length > 12000 || !/^[\w-]{10,80}$/.test(data.clientBatch || '')) throw new HttpError(400,'收藏索引格式不对。');
  const host = data.platform === 'douyin' ? 'www.douyin.com' : 'www.xiaohongshu.com';
  let author;
  if (data.source==='author') {
    const id=clean(data.author?.id,180);
    const validId=data.platform==='douyin'?/^MS4wLjAB[A-Za-z0-9_-]{8,172}$/:/^[a-f0-9]{24}$/i;
    if (!validId.test(id)) throw new HttpError(400,'没有读到有效的作者主页。');
    const avatarValue=clean(data.author?.avatar,2000);
    const image=URL.canParse(avatarValue)?new URL(avatarValue):null;
    const avatar=image?.protocol==='https:'&&!image.username&&!image.password&&!image.port&&
      avatarHosts.some(domain=>image.hostname.endsWith('.'+domain)) ? image.href : '';
    const path=data.platform==='douyin'?'/user/':'/user/profile/';
    const url='https://'+host+path+id;
    const profileValue=clean(data.author?.url,2500);
    const profile=URL.canParse(profileValue)?new URL(profileValue):null;
    const query=new URLSearchParams();
    if (data.platform==='xiaohongshu'&&profile&&profile.origin+profile.pathname.replace(/\/$/,'')===url&&
      !profile.username&&!profile.password) {
      const token=profile.searchParams.get('xsec_token');
      if (token&&token.length<1400) query.set('xsec_token',token);
      const source=clean(profile.searchParams.get('xsec_source'),48);
      if (token&&source) query.set('xsec_source',source);
    }
    author={id,name:clean(data.author?.name,100),avatar,url:query.has('xsec_token')?url+'?'+query:url};
  }
  const itemSet = new Map();
  for (const raw of data.items) {
    if (typeof raw?.id !== 'string' || typeof raw.url !== 'string') continue;
    try {
      const url = new URL(raw.url);
      const parts = url.pathname.split('/').filter(Boolean);
      if (url.protocol !== 'https:' || url.hostname !== host || url.username || url.password || url.port ||
        parts.length !== 2 || parts[1] !== raw.id) continue;
      const kind = data.platform === 'douyin'
        ? ['video','note'].includes(parts[0]) && /^\d{15,23}$/.test(raw.id) && (parts[0] === 'video' ? 'video' : 'image')
        : parts[0] === 'explore' && /^[\da-f]{24}$/i.test(raw.id) && (['video','image'].includes(raw.kind) ? raw.kind : 'unknown');
      if (!kind) continue;
      let viewUrl;
      if (data.platform === 'xiaohongshu' && typeof raw.viewUrl === 'string') {
        const view = URL.canParse(raw.viewUrl) ? new URL(raw.viewUrl) : null;
        const token = view?.searchParams.get('xsec_token');
        if (view && view.origin === url.origin && !view.username && !view.password && view.pathname.split('/').filter(Boolean).at(-1) === raw.id &&
          token && token.length < 1400) {
          const query = new URLSearchParams({ xsec_token:token });
          const source = clean(view.searchParams.get('xsec_source'),48);
          if (source) query.set('xsec_source',source);
          viewUrl = url.origin + url.pathname + '?' + query;
        }
      }
      itemSet.set(raw.id,{ id:raw.id,url:url.origin + url.pathname,viewUrl,kind,title:clean(raw.title,450) });
    } catch { /* ignore malformed browser entries */ }
  }
  if (!itemSet.size && (data.items.length||author)) throw new HttpError(400,'索引里没有可同步的作品链接。');
  const observed = data.verification?.expectedCount;
  const limited=data.verification?.reason==='item_limit';
  return { items:[...itemSet.values()], platform:data.platform, source:author?'author':data.source === 'liked' ? 'liked' : 'saved',author,
    clientBatch:data.clientBatch, capture:data.captureOriginal===true, verification:{
      status:!limited&&data.verification?.status === 'complete_web_list' && itemSet.size === data.items.length ? 'complete_web_list' : 'unverified_or_partial',
      ...(limited&&{reason:'item_limit'}),
      expectedCount:Number.isInteger(observed) && observed >= 0 && observed <= 100000 ? observed : null,
      exportedCount:itemSet.size,
    } };
}

export function createApplication(config, options = {}) {
  const db = database(config.path);
  let closing=false;
  const canClaim=()=>!closing;
  const mobileAccess=createMobileAccess(db);
  const demo = options.demo || (config.demoEnabled ? JSON.parse(readFileSync(demoPath,'utf8')) : { places:[], review:[] });
  const qwenFetch=pooledQwenFetch();
  const vendors = options.vendors || {
    qwen:config.live && config.qwenAllowed && qwenClient({ key:config.keys.qwen,base:config.keys.base,model:config.keys.model,archive:config.archive },qwenFetch),
    amap:config.keys.amap && amapClient(config.keys.amap),
  };
  const agent=!config.paused&&config.live&&config.qwenAllowed&&vendors.amap&&
    poiAgent({...config.keys,key:config.keys.qwen},vendors.amap,qwenFetch);
  const retryPoi=options.poiAgent||(agent&&async function (mention,recheckRules) {
    const ruleMatch=recheckRules?await resolveMention(mention,vendors.amap):null;
    return ruleMatch?.selected?ruleMatch:(await agent(mention))||ruleMatch;
  });
  const poiFallback=poiFallbackWorker(db,config.paused?null:retryPoi,canClaim);
  const transcribe=options.transcribe||speechEngine(config.speech);
  const okdataMode=config.sourceMode==='okdata';
  const worker=makeProcessor(db,config.paused?{}:vendors,{archive:config.archive,transcribe,requireScreening:okdataMode,canClaim,
    queuePoiFallback:retryPoi?poiFallback.kick:null});
  const backup=okdataBackup(db,config,options.backupClient||
    (config.keys.okdata&&config.dailyBudget ? okdataClient(config.keys.okdata) : null),options.browserArchive);
  const browserWorker=browserArchiveWorker(db,config,{
    archive:options.browserArchive,transcribe,backup,resolveOriginal:options.resolveOriginal||resolvePublicPost,onSettled:worker.kick,canClaim,
  });
  const screen=foodScreeningWorker(db,{
    classify:okdataMode&&!config.paused&&(options.screenTitles||
      (config.live&&config.qwenAllowed&&qwenScreenClient({...config.keys,key:config.keys.qwen},qwenFetch))),
    queueMaterial:batch=>scheduleServerResolution(db,batch.user_id,batch.id,'okdata'),
    onReady(){ browserWorker.kick();worker.kick(); },
    canClaim,
  });
  const workers=[worker,browserWorker,screen,poiFallback];
  function quiesce() {
    closing=true;
    for (const service of workers) service.stop();
  }
  const rate = new Map();
  let extensionZip;
  const tls = config.origin.startsWith('https://');

  const previous = new Map();
  if (config.demoEnabled) {
    for (const point of demo.places) for (const source of point.sources) {
      const list = previous.get(source.url) || [];
      list.push({ source, name:source.mention, selected:point, options:[], state:'confirmed' });
      previous.set(source.url,list);
    }
    for (const item of demo.review) {
      const list = previous.get(item.source.url) || [];
      list.push({ source:item.source, name:item.name, selected:item.options[0], options:item.options,
        state:item.options.length?'review':'unmatched' });
      previous.set(item.source.url,list);
    }
  }
  function reusePilot(userId, batchId) {
    if (!previous.size) return;
    transaction(db, () => {
      const posts = db.prepare(`SELECT p.id,p.url FROM posts p JOIN batch_posts b ON p.id=b.post_id
        WHERE b.batch_id=? AND p.user_id=? AND p.stage='media' AND p.state='queued' AND p.lease=0`).all(batchId,userId);
      const fill = db.prepare('INSERT OR IGNORE INTO sightings (id,post_id,source_name,signals,state,selected,options) VALUES (?,?,?,?,?,?,?)');
      const update = db.prepare("UPDATE posts SET state='done',stage='done',assets=?,error=null,lease=0,updated=? WHERE id=?");
      for (const post of posts) {
        const rows = previous.get(post.url);
        if (!rows?.length) continue;
        for (const row of rows) {
          const signals = { evidence:row.source.evidence };
          fill.run(randomUUID(),post.id,row.name,JSON.stringify(signals),row.state,
            row.selected ? JSON.stringify(row.selected) : null,JSON.stringify(row.options));
        }
        update.run(JSON.stringify({ replayed:true, receipts:rows[0].source.receipts || [] }),Date.now(),post.id);
      }
    });
  }

  function cookie(res,token) {
    res.setHeader('Set-Cookie',sessionCookie + '=' + token + '; Path=/; HttpOnly; SameSite=Strict; Max-Age=' +
      (token ? sessionDays * 86400 : 0) + (tls ? '; Secure' : ''));
  }
  function session(req) {
    const token = req.headers.cookie?.split(';').map(value => value.trim().split('='))
      .find(([name]) => name === sessionCookie)?.[1];
    if (!TOKEN.test(token || '')) return undefined;
    return db.prepare('SELECT s.hash,s.user_id,u.username FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.hash=? AND s.expires>?')
      .get(hashSecret(token),Date.now());
  }
  function device(req) {
    const token = (req.headers.authorization || '').replace(/^Bearer /,'');
    if (!TOKEN.test(token)) return undefined;
    return db.prepare(`SELECT d.user_id,u.username FROM devices d
      JOIN sessions s ON d.session_hash=s.hash JOIN users u ON u.id=d.user_id
      WHERE d.hash=? AND s.expires>?`).get(hashSecret(token),Date.now());
  }
  function sameOrigin(req,origin=config.origin) {
    if (req.headers.origin !== origin) throw new HttpError(403,'请在拾店页面完成操作。');
  }
  function allowAuth(req) {
    const peer=req.socket.remoteAddress;
    const visitor=req.headers['cf-connecting-ip'];
    const ip=config.inviteHash&&['127.0.0.1','::ffff:127.0.0.1','::1'].includes(peer)&&isIP(visitor)?visitor:peer;
    const now = Date.now();
    const current = rate.get(ip);
    if (current && current.end > now && current.n >= 20) throw new HttpError(429,'尝试次数过多，请 10 分钟后再试。');
    if (!current || current.end <= now) rate.set(ip,{ end:now+600000,n:1 });
    else current.n++;
    if (rate.size > 500) for (const [address,c] of rate) if (c.end <= now) rate.delete(address);
  }
  async function auth(req,res, action, mobile=false) {
    sameOrigin(req,mobile?config.mobile.origin:config.origin);
    const values = await body(req);
    if (action==='register'&&config.inviteHash&&
      (!TOKEN.test(values.invite||'')||hashSecret(String(values.invite))!==config.inviteHash)) {
      throw new HttpError(403,'请用收到的拾店试用链接注册。');
    }
    allowAuth(req);
    const username = clean(values.username,36);
    const login = username.normalize('NFKC').toLowerCase();
    const password = typeof values.password === 'string' ? values.password : '';
    if (!/^[\p{L}\p{N}_.-]{2,32}$/u.test(login) || password.length < 8 || password.length > 128) {
      throw new HttpError(400,'账号用 2 到 32 个字符，密码至少 8 位。');
    }
    let row = db.prepare('SELECT * FROM users WHERE login=?').get(login);
    if (action === 'register') {
      if (row) throw new HttpError(409,'这个账号已存在，可以直接登录。');
      row = { id:randomUUID(),username,password:await hashPassword(password) };
      try { db.prepare('INSERT INTO users VALUES (?,?,?,?)').run(row.id,username,login,row.password); }
      catch (error) {
        if (String(error.message).includes('UNIQUE')) throw new HttpError(409,'这个账号已存在，可以直接登录。');
        throw error;
      }
    } else if (!await checkPassword(password,row?.password)) throw new HttpError(401,'账号或密码不正确。');
    if (mobile) mobileAccess.begin(row.id,res,mobileAccess.session(req));
    else {
      const old = session(req);
      if (old) db.prepare('DELETE FROM sessions WHERE hash=?').run(old.hash);
      db.prepare('DELETE FROM sessions WHERE expires<=?').run(Date.now());
      cookie(res,beginSession(db,row));
    }
    send(res,action === 'register' ? 201 : 200,{ username:row.username });
  }

  function extensionCors(req,res) {
    const allowed = req.headers.origin;
    if (allowed && (!/^chrome-extension:\/\/[a-p]{32}$/.test(allowed) ||
      config.extensionId && allowed !== 'chrome-extension://' + config.extensionId)) throw new HttpError(403,'请使用拾店的浏览器插件。');
    if (allowed) res.setHeader('Access-Control-Allow-Origin',allowed);
    res.setHeader('Vary','Origin');
    res.setHeader('Access-Control-Allow-Headers','Content-Type, Authorization');
    res.setHeader('Access-Control-Allow-Methods','GET, POST, OPTIONS');
  }

  async function route(req,res,mobile) {
    setHeaders(res, Boolean(config.amapJs));
    const url = new URL(req.url,'http://localhost');
    const path = url.pathname, verb = req.method;
    if (!mobile&&verb==='GET'&&path==='/healthz') {
      if (closing) return send(res,503,{ok:false});
      db.prepare('SELECT 1 FROM posts LIMIT 1').get();
      const local=['127.0.0.1','::1','::ffff:127.0.0.1'].includes(req.socket.remoteAddress);
      return send(res,200,{ok:true,app:'shidian',...(local&&{pid:process.pid})});
    }
    const mapInit=path==='/_AMapService/v3/log/init'&&verb==='GET'&&config.amapJs;
    if (mobile) {
      if (req.headers.host!==new URL(config.mobile.origin).host) throw new HttpError(421,'请用安装码里的局域网网址打开。');
      if ((path==='/'||path==='/mobile')&&verb==='GET') {
        res.writeHead(302,{Location:'/mobile/'}).end();
        return;
      }
      const mobileAsset=mobileFiles.has(path)||['/vendor/leaflet.js','/vendor/leaflet.css','/amap-map.js','/collection-map.js','/map-interactions.js'].includes(path);
      if (verb==='POST'&&path==='/api/login') return auth(req,res,'login',true);
      if (verb==='POST'&&path==='/api/mobile/logout') {
        sameOrigin(req,config.mobile.origin);
        const current=mobileAccess.session(req);
        if (current) mobileAccess.end(res,current);
        return send(res,200,{ok:true});
      }
      if (!((mobileAsset&&(verb==='GET'||verb==='HEAD'))||
        (verb==='GET'&&(path==='/api/mobile/map'||path==='/api/map/viewport'||mapInit)))) {
        throw new HttpError(404,'手机地图只提供地图查看。');
      }
    }
    if ((verb==='GET'||verb==='HEAD')&&staticFiles.has(path)) {
      const [file,mime] = staticFiles.get(path);
      try {
        const contents = readFileSync(new URL('./' + file,import.meta.url));
        res.writeHead(200,{'Content-Type':mime,'Content-Length':contents.length,'Cache-Control':'no-cache'});
        res.end(verb==='HEAD'?undefined:contents);
      } catch (error) { if (error.code === 'ENOENT') throw new HttpError(404,'文件不存在。'); throw error; }
      return;
    }
    if (verb === 'GET' && path === '/health') return send(res,200,{ok:true,worker:worker.ready,paused:config.paused});
    if (verb === 'GET' && path === '/api/session') {
      const active = session(req);
      return send(res,200,{ username:active?.username ?? null, ready:worker.ready, map:Boolean(vendors.amap?.mapViewport),
        amapJsKey:active?config.amapJs?.key:undefined,
        demo:config.demoEnabled, extensionStore:config.storeUrl, mobileInstall:Boolean(config.mobile),
        ...(config.inviteHash&&{inviteRequired:true}) });
    }
    if (verb==='GET'&&path==='/api/mobile/install') {
      if (!mobileServer?.listening) throw new HttpError(503,'本机的手机地图服务未启动。');
      return send(res,200,await mobileAccess.install(config.mobile.origin));
    }
    if (verb === 'POST' && path === '/api/register') return auth(req,res,'register');
    if (verb === 'POST' && path === '/api/login') return auth(req,res,'login');

    if (path.startsWith('/api/extension/')) {
      extensionCors(req,res);
      if (verb === 'OPTIONS') { res.writeHead(204); res.end(); return; }
      const account = device(req);
      if (!account) throw new HttpError(401,'插件连接已失效。回拾店重新连接后再同步。');
      if (verb === 'GET' && path === '/api/extension/pair') return send(res,200,{
        username:account.username,sourceMode:config.sourceMode,paused:config.paused,
      });
      if (verb === 'POST' && path === '/api/extension/import') {
        const batch = sanitizeBatch(await body(req,MAX_BODY));
        const saved = saveBatch(db,account.user_id,batch);
        if (saved.deleted) throw new HttpError(410,'这批任务已删除，请在原页面重新同步。');
        if (config.paused||okdataMode) return send(res,201,{
          ...saved,jobs:[],manualStart:true,paused:config.paused,
        });
        if (config.sourceMode==='server') {
          const serverQueued=saved.duplicate?0:scheduleServerResolution(db,account.user_id,saved.id);
          browserWorker.kick();
          worker.kick();
          return send(res,201,{...saved,serverQueued,jobs:[]});
        }
        let jobs;
        if (batch.capture) {
          if (!saved.duplicate) scheduleBrowserCapture(db,account.user_id,saved.id);
          jobs=browserJobs(db,account.user_id,saved.id);
        }
        worker.kick();
        return send(res,201,{...saved,...(jobs && {jobs})});
      }
      if (config.paused&&verb==='POST') throw new HttpError(503,'取材和分析已暂停。');
      if (verb==='POST'&&path==='/api/extension/resume') {
        const {batchId,platform}=await body(req);
        const batch=typeof batchId==='string'&&family.has(platform)&&db.prepare(
          'SELECT id FROM batches WHERE id=? AND user_id=? AND platform=? AND deleted_at IS NULL')
          .get(batchId,account.user_id,platform);
        if (!batch) throw new HttpError(404,'找不到这批处理任务。');
        if (okdataMode) return send(res,200,{id:batch.id,jobs:[]});
        if (config.sourceMode==='server') {
          scheduleServerResolution(db,account.user_id,batch.id);
          browserWorker.kick();
          worker.kick();
          return send(res,200,{id:batch.id,jobs:[]});
        }
        scheduleBrowserCapture(db,account.user_id,batch.id);
        worker.kick();
        return send(res,200,{id:batch.id,jobs:browserJobs(db,account.user_id,batch.id)});
      }
      if (verb === 'POST' && path === '/api/extension/capture') {
        if (okdataMode) throw new HttpError(409,'请从拾店的处理进度页开始分析。');
        const { batchId,platform,id,snapshot }=await body(req,128*1024);
        if (!family.has(platform)||typeof id!=='string'||typeof batchId!=='string'||id.length>30||batchId.length>50) {
          throw new HttpError(400,'原帖素材格式不对。');
        }
        const state=acceptBrowserCapture(db,account.user_id,batchId,platform,id,snapshot,Boolean(backup));
        if (!state) throw new HttpError(404,'找不到这次同步的原帖。');
        browserWorker.kick();
        worker.kick();
        return send(res,202,{state});
      }
      throw new HttpError(404,'接口不存在。');
    }
    if (!path.startsWith('/api/') && path !== '/extension.zip' && !mapInit) throw new HttpError(404,'页面不存在。');
    const current = mobile ? mobileAccess.session(req) : session(req);
    if (!current) throw new HttpError(401,'用已有的拾店账号登录。');
    if (path==='/api/mobile/map'&&verb==='GET') return send(res,200,{
      ...mobileMapState(db,current.user_id,vendors,config.amapJs),mobile,
    });
    if (mapInit) {
      const callback=url.searchParams.get('callback')||'';
      if (req.url.length>2048||url.searchParams.get('key')!==config.amapJs.key||!/^jsonp_[\d_]{1,60}$/.test(callback)||
        url.searchParams.getAll('callback').length!==1||url.searchParams.getAll('key').length!==1) {
        throw new HttpError(400,'地图初始化参数无效。');
      }
      const upstream=new URL(amapJsLogUrl);
      upstream.search=url.search;
      upstream.searchParams.set('jscode',config.amapJs.code);
      const response=await fetch(upstream,{dispatcher:amapJsProxy,redirect:'error',signal:AbortSignal.timeout(6000),
        headers:{Referer:config.origin+'/'}});
      if (!response.ok) {
        await response.body?.cancel();
        throw new HttpError(502,'高德地图暂不可用。');
      }
      const payload=(await response.text()).trim();
      const prefix=callback+'(';
      const normalized=payload.replace(/;$/,'');
      if (!normalized.startsWith(prefix)||!normalized.endsWith(')')) throw new HttpError(502,'高德地图暂不可用。');
      let result;
      try { result=JSON.parse(normalized.slice(prefix.length,-1)); }
      catch { throw new HttpError(502,'高德地图暂不可用。'); }
      const {status,info,infocode,version}=result;
      res.writeHead(200,{'Content-Type':'application/javascript;charset=utf-8','Cache-Control':'no-store'});
      res.end(prefix+JSON.stringify({status,info,infocode,version})+');');
      return;
    }
    if (verb==='POST'||verb==='DELETE') sameOrigin(req);
    if (path === '/api/logout' && verb === 'POST') {
      db.prepare('DELETE FROM sessions WHERE hash=?').run(current.hash);
      cookie(res,'');
      return send(res,200,{ok:true});
    }
    if (path === '/api/pair' && verb === 'POST') {
      const { deviceId } = await body(req);
      if (!/^[a-p]{32}$/.test(deviceId || '') || config.extensionId && deviceId !== config.extensionId) {
        throw new HttpError(400,'未识别到拾店插件。');
      }
      const token = secret();
      db.prepare('DELETE FROM devices WHERE session_hash=? AND client_id=?').run(current.hash,deviceId);
      db.prepare('INSERT INTO devices VALUES (?,?,?,?,?)').run(hashSecret(token),current.hash,current.user_id,deviceId,Date.now());
      return send(res,200,{ token,username:current.username });
    }
    if (path === '/api/state' && verb === 'GET') return send(res,200,{...userState(db,current.user_id),
      paused:config.paused,sourceMode:config.sourceMode,screeningReady:screen.ready,okdataReady:Boolean(backup),poiAgentReady:Boolean(retryPoi)});
    if (path === '/api/demo' && verb === 'GET' && config.demoEnabled) return send(res,200,demo);
    if (path === '/api/demo/import' && verb === 'POST' && config.demoEnabled) {
      const records = [...previous.entries()].map(([url, rows]) => {
        const item = rows[0].source;
        return { platform:item.platform, id:url.split('/').at(-1), url, title:item.title,
          kind:url.includes('/video/') ? 'video' : 'image' };
      });
      for (const platform of family) {
        const items = records.filter(item => item.platform === platform);
        if (!items.length) continue;
        const prefix='shidian-three-pilot-'+platform;
        const prior=db.prepare(`SELECT client_batch,deleted_at FROM batches WHERE user_id=?
          AND (client_batch=? OR client_batch LIKE ?) ORDER BY rowid DESC LIMIT 1`)
          .get(current.user_id,prefix,prefix+'-%');
        const clientBatch=prior?.deleted_at?prefix+'-'+randomUUID():prior?.client_batch||prefix;
        const batch = saveBatch(db,current.user_id,{
          clientBatch,source:'saved',platform,items,
          verification:{ status:'pilot_replay',exportedCount:items.length },
        });
        reusePilot(current.user_id,batch.id);
      }
      return send(res,201,{count:records.length});
    }
    if (path === '/extension.zip' && verb === 'GET') {
      extensionZip ??= buildExtension(config.origin,config.sourceMode);
      res.writeHead(200,{'Content-Type':'application/zip','Content-Disposition':'attachment; filename="shidian-extension.zip"',
        'Content-Length':extensionZip.length,'Cache-Control':'no-store'});
      res.end(extensionZip);
      return;
    }
    if (/^\/api\/review\/[0-9a-f-]{36}$/.test(path) && verb === 'POST') {
      const { optionId } = await body(req);
      if (optionId !== null && typeof optionId !== 'string') throw new HttpError(400,'请选择一家门店。');
      if (!updateReview(db,current.user_id,path.split('/').at(-1),optionId)) throw new HttpError(404,'该条目已更新或不存在。');
      return send(res,200,{ok:true});
    }
    if (path==='/api/unmatched/retry-all'&&verb==='POST') {
      if (!retryPoi||config.paused) throw new HttpError(503,'千问补查暂不可用。');
      const result=queueUnmatchedForRetry(db,current.user_id);
      poiFallback.kick();
      return send(res,202,result);
    }
    const retryPoiRoute=path.match(/^\/api\/unmatched\/([0-9a-f-]{36})\/retry$/);
    if (retryPoiRoute&&verb==='POST') {
      if (!retryPoi||config.paused) throw new HttpError(503,'千问补查暂不可用。');
      const id=retryPoiRoute[1];
      const mention=unmatchedMention(db,current.user_id,id);
      if (!mention) throw new HttpError(404,'找不到这条未匹配的门店。');
      let result;
      try {
        result=await poiFallback.run(id,current.user_id);
      } catch {
        throw new HttpError(503,'千问或高德暂未完成补查，请稍后重试。');
      }
      if (!result) throw new HttpError(409,'千问正在补查，请稍后再试。');
      return send(res,200,result);
    }
    if (path === '/api/imports/retry' && verb === 'POST') {
      if (config.paused) throw new HttpError(503,'取材和分析已暂停。');
      db.prepare("UPDATE posts SET state='queued',available=?,lease=0,error=null,attempts=0 WHERE user_id=? AND state='failed'")
        .run(Date.now(),current.user_id);
      worker.kick();
      return send(res,200,{ok:true});
    }
    const resolveTask=path.match(/^\/api\/imports\/([0-9a-f-]{36})\/resolve$/);
    if (resolveTask&&verb==='POST') {
      if (config.paused) throw new HttpError(503,'取材和分析已暂停。');
      if (config.sourceMode==='browser') throw new HttpError(409,'请从插件启动取材。');
      const batch=db.prepare('SELECT id,screening_state FROM batches WHERE id=? AND user_id=? AND deleted_at IS NULL')
        .get(resolveTask[1],current.user_id);
      if (!batch) throw new HttpError(404,'找不到这批处理任务。');
      if (okdataMode&&batch.screening_state!=='ready') {
        if (!screen.ready) throw new HttpError(503,'千问轻筛服务尚未开启。');
        db.prepare("UPDATE batches SET screening_state='screening' WHERE id=? AND screening_state IN ('waiting','error')").run(batch.id);
        screen.kick();
        return send(res,202,{ok:true,screening:true});
      }
      const count=transaction(db,()=>{
        if (okdataMode) db.prepare(`UPDATE paid_calls SET last_error=NULL
          WHERE outcome='released' AND json_extract(last_error,'$.retryLimit') IS NOT NULL
            AND coalesce(json_extract(last_error,'$.retryAt'),0)<=?
            AND post_id IN (SELECT p.id FROM posts p JOIN batch_posts bp ON bp.post_id=p.id
              JOIN browser_material m ON m.post_id=p.id WHERE bp.batch_id=? AND p.user_id=?
              AND p.state='queued' AND p.stage='media' AND m.state IN ('partial','unavailable'))`)
          .run(Date.now(),batch.id,current.user_id);
        return scheduleServerResolution(db,current.user_id,batch.id,config.sourceMode);
      });
      browserWorker.kick();
      worker.kick();
      return send(res,200,{ok:true,count});
    }
    const importTask=path.match(/^\/api\/imports\/([0-9a-f-]{36})$/);
    if (importTask&&verb==='DELETE') {
      if (!deleteBatch(db,current.user_id,importTask[1])) throw new HttpError(404,'这批任务已删除或不存在。');
      return send(res,200,{ok:true});
    }
    if (path === '/api/map/location' && verb === 'POST') {
      const {lng,lat}=await body(req);
      if (!validMapPoint({lng,lat})) throw new HttpError(400,'定位坐标无效。');
      if (!vendors.amap?.mapLocation) throw new HttpError(503,'地图定位服务暂不可用。');
      const location=await vendors.amap.mapLocation({lng,lat});
      if (!location||!validMapPoint(location)) throw new HttpError(502,'暂时无法将当前位置显示到高德地图。');
      return send(res,200,location);
    }
    if (path === '/api/map/viewport' && verb === 'GET') {
      if (!vendors.amap?.mapViewport) throw new HttpError(503,'高德底图暂不可用。');
      const viewport=Object.fromEntries(['lng','lat','zoom','width','height'].map(key=>[
        key,url.searchParams.get(key)?.trim()?Number(url.searchParams.get(key)):NaN,
      ]));
      if (!validMapPoint(viewport)||
        ![viewport.zoom,viewport.width,viewport.height].every(Number.isInteger)||
        !inRange(viewport.zoom,3,17)||![viewport.width,viewport.height].every(size=>inRange(size,64,1024))) {
        throw new HttpError(400,'地图视野参数无效。');
      }
      const request=new AbortController();
      res.once('close',()=>request.abort());
      const image=await vendors.amap.mapViewport(viewport,request.signal);
      if (request.signal.aborted) {
        await image?.body?.cancel().catch(()=>{});
        return;
      }
      if (!image) throw new HttpError(502,'高德底图暂不可用。');
      res.writeHead(200,{'Content-Type':image.headers.get('content-type'),'Cache-Control':'no-store'});
      await pipeline(Readable.fromWeb(image.body),res);
      return;
    }
    if (path === '/api/map' && verb === 'GET') {
      if (!vendors.amap?.map) throw new HttpError(503,'实时地图暂不可用。');
      const sample = url.searchParams.get('demo') === '1' && config.demoEnabled;
      const all = sample ? demo.places : userState(db,current.user_id).places;
      const city = url.searchParams.get('city');
      const focus = all.find(point => point.id === url.searchParams.get('focus'));
      const subset = city ? all.filter(point => point.city === city) : all;
      const found = await vendors.amap.map(focus ? [focus,...subset.filter(p => p.id !== focus.id)] : subset,focus);
      if (!found) throw new HttpError(404,'没有可显示的地图。');
      res.writeHead(200,{'Content-Type':found.headers.get('content-type'),'Cache-Control':'no-store'});
      await pipeline(Readable.fromWeb(found.body),res);
      return;
    }
    throw new HttpError(404,'接口不存在。');
  }

  const handle=mobile=>(req,res) => route(req,res,mobile).catch(error => {
    if (res.headersSent || res.destroyed) { res.destroy(); return; }
    if (!(error instanceof HttpError)) console.error('Request failure',error.name,error.code || '',String(error.stack).split('\n')[1] || '', error.code?.startsWith('ERR_SQLITE') ? error.message : '');
    send(res,error.status || 500,{error:error instanceof HttpError ? error.message : '暂时无法完成操作，请稍后再试。'});
  });
  const server=http.createServer(handle(false));
  const mobileServer=config.mobile?http.createServer(handle(true)):null;
  server.requestTimeout = 35000;
  if (mobileServer) mobileServer.requestTimeout=15000;
  server.on('close',() => { quiesce();mobileServer?.close(); });
  return { server,mobileServer,db,worker,browserWorker,screen,poiFallback,quiesce,busy:()=>workers.some(service=>service.busy()) };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const config = configFromEnv();
  const { server,mobileServer,db,worker,browserWorker,screen,poiFallback,quiesce,busy } = createApplication(config);
  let stopping=false;
  async function shutdown() {
    if (stopping) return;
    stopping=true;
    quiesce();
    let closed=false;
    server.close(()=>{closed=true;});
    mobileServer?.close();
    const deadline=Date.now()+12_000;
    while ((!closed||busy())&&Date.now()<deadline) await sleep(150);
    console.log(busy()?'拾店已保存队列，未完成的任务将在下次启动后继续。':'拾店已平稳停止。');
    server.closeAllConnections();
    mobileServer?.closeAllConnections();
    process.exit(0);
  }
  process.on('SIGTERM',shutdown);
  process.on('SIGINT',shutdown);
  server.listen(config.port,config.host,() => {
    if (!config.paused) {
      const recovered=recoverInterruptedWork(db);
      if (Object.values(recovered).some(Boolean)) console.log('拾店恢复中断任务',JSON.stringify(recovered));
      browserWorker.start();
      worker.start();
      screen.start();
      poiFallback.start();
    }
    console.log('拾店 ' + config.origin + ' · ' + (config.paused?'取材和分析已暂停':worker.ready?'自动分析已启动':'已启动，实时分析待配置'));
    if (mobileServer) {
      mobileServer.on('error',error=>console.error('手机地图未启动',error.code));
      mobileServer.listen(config.mobile.port,config.mobile.host,()=>console.log('拾店手机地图 '+config.mobile.origin+'/mobile/'));
    }
  });
}
