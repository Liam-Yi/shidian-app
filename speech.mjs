import { execFile } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { maxInlineVideoBytes } from './vendors.mjs';

const execute=promisify(execFile);
const script=fileURLToPath(new URL('./scripts/transcribe.py',import.meta.url));

export function speechEngine({model,python}) {
  if (!model) return null;
  return async (path,mode)=>{
    const args=mode==='frames'?['--frames-only']:mode==='compatible'?['--compatible-video']:[];
    const {stdout}=await execute(python,[script,path,model,...args],{
      timeout:180_000,maxBuffer:2*1024*1024,env:{PATH:process.env.PATH,PYTHONUTF8:'1'},
    });
    return JSON.parse(stdout.trim());
  };
}

const videoFile=assets=>assets.items.find(item=>item.kind==='video'&&item.file)?.file;
const validFilename=file=>Boolean(file && /^[\w-]+\.(?:mp4|mov)$/.test(file.filename));

export async function prepareVideoFrames(archive,post,assets,engine) {
  const file=videoFile(assets);
  if (!engine||!validFilename(file)||file.size<=maxInlineVideoBytes||assets.frames?.length) return assets;
  try {
    const {frames}=await engine(join(archive,post.id,file.filename),'frames');
    return {...assets,frames};
  } catch { return assets; }
}

export async function convertArchivedVideo(archive,post,assets,engine) {
  const source=videoFile(assets);
  if (!engine||!validFilename(source)||source.filename==='vision-h264.mp4') return null;
  const folder=join(archive,post.id);
  try {
    const {file}=await engine(join(folder,source.filename),'compatible');
    if (file?.filename!=='vision-h264.mp4'||file.mime!=='video/mp4'||(await stat(join(folder,file.filename))).size!==file.size) return null;
    return prepareVideoFrames(archive,post,{...assets,frames:[],items:assets.items.map(item=>
      item.kind==='video'?{...item,urls:[],file}:item)},engine);
  } catch { return null; }
}

export async function transcribeArchivedVideo(archive,post,assets,transcribe) {
  if (assets.kind!=='video') return assets;
  if (assets.transcript) return {...assets,speech:{state:'ready',source:'browser-captions'}};
  const file=videoFile(assets);
  if (!transcribe||!validFilename(file)) {
    return {...assets,speech:{state:'unavailable'}};
  }
  const path=join(archive,post.id,file.filename);
  try {
    if ((await stat(path)).size!==file.size) return {...assets,speech:{state:'unavailable'}};
    const speech=await transcribe(path);
    return {...assets,transcript:speech.text.slice(0,24000),speech:{...speech,source:'sensevoice'}};
  } catch {
    return {...assets,speech:{state:'unavailable'}};
  }
}
