import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, linkSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import { configFromEnv } from '../server.mjs';

const root=fileURLToPath(new URL('../',import.meta.url));
const script=fileURLToPath(import.meta.url);
let env={};
try { env=parseEnv(readFileSync(join(root,'.env'),'utf8')); }
catch(error) { if (error.code!=='ENOENT') throw error; }
const config=configFromEnv({...env,...process.env});
const data=dirname(config.path);
const supervisorFile=join(data,'local-supervisor.pid');
const serverFile=join(data,'local-server.pid');
const logPath=join(data,'local-server.log');
const serverPath=join(root,'server.mjs');
const host=config.host==='0.0.0.0'?'127.0.0.1':config.host==='::'?'::1':config.host;
const origin='http://'+(host.includes(':')?'['+host+']':host)+':'+config.port;

function pidAt(file) {
  try {
    const pid=Number(readFileSync(file,'utf8').trim());
    return Number.isSafeInteger(pid)&&pid>1?pid:0;
  } catch(error) {
    if (error.code==='ENOENT') return 0;
    throw error;
  }
}

function alive(pid) {
  if (!pid) return false;
  try { process.kill(pid,0);return true; }
  catch (error) { if (error.code==='ESRCH') return false;throw error; }
}

function signal(pid,name) {
  if (!pid) return;
  try { process.kill(pid,name); }
  catch (error) { if (error.code!=='ESRCH') throw error; }
}

function removeOwned(file,pid) {
  if (pidAt(file)===pid) {
    try { unlinkSync(file); }
    catch (error) { if (error.code!=='ENOENT') throw error; }
  }
}

function takeOwnership() {
  const temp=supervisorFile+'.'+randomUUID();
  writeFileSync(temp,process.pid+'\n',{mode:0o600,flag:'wx'});
  try {
    for (let attempt=0;attempt<2;attempt++) {
      try { linkSync(temp,supervisorFile);return true; }
      catch (error) {
        if (error.code!=='EEXIST') throw error;
        const previous=pidAt(supervisorFile);
        if (alive(previous)) return false;
        removeOwned(supervisorFile,previous);
      }
    }
    return false;
  } finally { unlinkSync(temp); }
}

async function health() {
  try {
    const response=await fetch(origin+'/healthz',{cache:'no-store',signal:AbortSignal.timeout(1600)});
    if (!response.ok) return null;
    const state=await response.json();
    return state.ok===true&&state.app==='shidian'?state:null;
  } catch { return null; }
}

async function until(read,timeout) {
  const deadline=Date.now()+timeout;
  do {
    const result=await read();
    if (result) return result;
    if (Date.now()>=deadline) return null;
    await sleep(300);
  } while (true);
}

async function terminate(pid) {
  signal(pid,'SIGTERM');
  if (!await until(()=>!alive(pid),14_000)) {
    signal(pid,'SIGKILL');
    if (!await until(()=>!alive(pid),2500)) throw new Error('旧服务尚未退出，稍后重试。');
  }
}

async function supervise() {
  if (!takeOwnership()) return;
  let stopping=false,restart=false,managedPid=0,failures=0;
  process.on('SIGTERM',()=>{stopping=true;});
  process.on('SIGINT',()=>{stopping=true;});
  process.on('SIGHUP',()=>{restart=true;});
  try {
    const running=await health();
    if (running) {
      if (!running.pid||running.pid!==pidAt(serverFile)) throw new Error('已有一个手动启动的拾店实例，请先检查它的状态。');
      managedPid=running.pid;
    }
    while (!stopping) {
      restart=false;
      if (!managedPid) {
        const child=spawn(process.execPath,['--disable-warning=ExperimentalWarning','--env-file-if-exists=.env',serverPath],
          {cwd:root,stdio:['ignore','inherit','inherit']});
        child.on('error',error=>console.error('拾店无法启动',error.code||error.name));
        managedPid=child.pid||0;
        if (managedPid) writeFileSync(serverFile,managedPid+'\n',{mode:0o600});
      }
      const launched=Date.now();
      let healthy=false,missed=0;
      while (!stopping&&!restart&&alive(managedPid)) {
        const state=await health();
        if (state&&(!state.pid||state.pid===managedPid)) {
          healthy=true;
          missed=0;
        } else if (Date.now()-launched>10_000&&++missed>=3) {
          console.error('拾店服务健康检查连续失败，正在重启。');
          break;
        }
        await sleep(2000);
      }
      if (alive(managedPid)) await terminate(managedPid);
      if (managedPid) removeOwned(serverFile,managedPid);
      managedPid=0;
      if (stopping) break;
      failures=healthy?0:failures+1;
      if (!restart) {
        const retryAt=Date.now()+Math.min(30_000,1000*2**Math.min(failures,5));
        while (!stopping&&!restart&&Date.now()<retryAt) await sleep(500);
      }
    }
  } finally {
    if (alive(managedPid)) await terminate(managedPid);
    if (managedPid) removeOwned(serverFile,managedPid);
    removeOwned(supervisorFile,process.pid);
  }
}

async function command(action) {
  if (action==='status') {
    const running=await health();
    const supervised=alive(pidAt(supervisorFile));
    console.log(JSON.stringify({running:Boolean(running),supervised,url:origin,log:logPath}));
    return;
  }
  if (action==='stop') {
    const pid=pidAt(supervisorFile);
    if (!alive(pid)) return console.log('拾店未在自动守护模式下运行。');
    signal(pid,'SIGTERM');
    if (!await until(()=>!alive(pid),22_000)) throw new Error('服务等待退出中，请查看运行日志。');
    return console.log('拾店已停止。');
  }
  if (action==='start') {
    if (!alive(pidAt(supervisorFile))) {
      const fd=openSync(logPath,'a',0o600);
      try {
        const child=spawn(process.execPath,[script,'supervise'],{cwd:root,detached:true,stdio:['ignore',fd,fd]});
        child.unref();
      } finally { closeSync(fd); }
    }
  } else if (action!=='restart') throw new Error('用法 npm run service -- start|status|restart|stop');
  const oldPid=action==='restart'?pidAt(serverFile):0;
  if (action==='restart') {
    const supervisor=pidAt(supervisorFile);
    if (!alive(supervisor)) throw new Error('拾店未在自动守护模式下运行，请先用 start 启动。');
    signal(supervisor,'SIGHUP');
  }
  const ready=await until(async()=>{
    if (!alive(pidAt(supervisorFile))) return null;
    const state=await health();
    const pid=pidAt(serverFile);
    return state&&pid&&pid!==oldPid&&(!state.pid||state.pid===pid)?state:null;
  },22_000);
  if (!ready) throw new Error('拾店启动检查未通过，请查看 '+logPath);
  console.log('拾店已就绪 '+origin);
}

try {
  mkdirSync(data,{recursive:true,mode:0o700});
  const action=process.argv[2]||'status';
  await (action==='supervise'?supervise():command(action));
} catch (error) {
  console.error(error.message);
  process.exitCode=1;
}
