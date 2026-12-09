import { networkInterfaces } from 'node:os';
import { isIPv4 } from 'node:net';
import QRCode from 'qrcode';
import { hashSecret, secret, userState } from './db.mjs';

const sessionMs = 30 * 86_400_000;
const cookieName = 'shidian_map';
const tokenPattern = /^[A-Za-z0-9_-]{43}$/;
const isLan = address => isIPv4(address) && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(address);

export const mobileFiles = new Map([
  ['/mobile/', ['web/mobile/index.html','text/html;charset=utf-8']],
  ['/mobile/app.js', ['web/mobile/app.js','text/javascript;charset=utf-8']],
  ['/mobile/app.css', ['web/mobile/app.css','text/css;charset=utf-8']],
  ['/mobile/manifest.webmanifest', ['web/mobile/manifest.webmanifest','application/manifest+json']],
  ['/mobile/icon.png', ['web/mobile/icon.png','image/png']],
]);

export function mobileConfig(env) {
  const requested = env.SHIDIAN_MOBILE_HOST;
  if (!requested) return null;
  const interfaces = Object.entries(networkInterfaces());
  const addresses = interfaces.filter(([name])=>/^(en|eth|wl|bridge)/.test(name))
    .flatMap(([,entries])=>entries).filter(item=>!item.internal&&isLan(item.address));
  const host = requested==='auto' ? addresses[0]?.address : requested;
  const port = Number(env.SHIDIAN_MOBILE_PORT||4318);
  if ((!isLan(host)&&host!=='127.0.0.1')||!Number.isInteger(port)||port<1024||port>65535) return null;
  return {host,port,origin:'http://'+host+':'+port};
}

export function createMobileAccess(db) {
  const insert=db.prepare('INSERT INTO mobile_sessions(hash,user_id,expires) VALUES (?,?,?)');
  const authenticate=db.prepare('SELECT hash,user_id FROM mobile_sessions WHERE hash=? AND expires>?');
  const revoke=db.prepare('DELETE FROM mobile_sessions WHERE hash=?');

  return {
    async install(origin) {
      const url=origin+'/mobile/';
      const image=await QRCode.toDataURL(url,{width:360,margin:3,errorCorrectionLevel:'M'});
      return {url,image};
    },
    begin(userId,res,previous) {
      const now=Date.now();
      if (previous) revoke.run(previous.hash);
      db.prepare('DELETE FROM mobile_sessions WHERE expires<=?').run(now);
      const token=secret();
      insert.run(hashSecret(token),userId,now+sessionMs);
      res.setHeader('Set-Cookie',`${cookieName}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${sessionMs/1000}`);
    },
    end(res,current) {
      revoke.run(current.hash);
      res.setHeader('Set-Cookie',`${cookieName}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`);
    },
    session(req) {
      const token=req.headers.cookie?.split(';').map(value=>value.trim())
        .find(value=>value.startsWith(cookieName+'='))?.slice(cookieName.length+1);
      return tokenPattern.test(token||'') ? authenticate.get(hashSecret(token),Date.now()) : undefined;
    },
  };
}

export function mobileMapState(db,userId,vendors,amapJs) {
  const {places,authors}=userState(db,userId);
  return {
    authors,
    places:places.map(({id,name,address,city,district,category,lng,lat,url,sources})=>({
      id,name,address,city,district,category,lng,lat,url,
      sources:sources.map(({platform,title,url,originIds})=>({platform,title,url,originIds})),
    })),
    map:Boolean(vendors.amap?.mapViewport), amapJsKey:amapJs?.key,
  };
}
