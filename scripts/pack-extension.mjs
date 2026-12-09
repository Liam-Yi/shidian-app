import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { crc32 } from 'node:zlib';

const directory = new URL('../extension/', import.meta.url);
const files = ['background.js','bridge.js','collector.js','detail.js','material-runner.js','options.html','options.js','icon16.png','icon48.png','icon128.png'];

export function buildExtension(origin,sourceMode='okdata') {
  const url = new URL(origin);
  const pattern = url.protocol + '//' + url.hostname + '/*';
  const manifest = JSON.parse(readFileSync(new URL('manifest.json',directory)));
  manifest.host_permissions = [pattern];
  manifest.content_scripts = [{ matches:[pattern],js:['bridge.js'],run_at:'document_start' }];
  const contents = [...files.map(file => [file,readFileSync(new URL(file,directory))]),
    ['manifest.json',Buffer.from(JSON.stringify(manifest,null,2))],
    ['app-origin.js',Buffer.from(`globalThis.SHIDIAN_ORIGIN = ${JSON.stringify(url.origin)};\n`+
      `globalThis.SHIDIAN_BROWSER_CAPTURE = ${sourceMode==='browser'};\n`)]];
  let offset = 0, centralSize = 0;
  const local = [], central = [];
  for (const [file,data] of contents) {
    const name = Buffer.from('shidian-extension/' + file);
    const sum = crc32(data);
    const a = Buffer.alloc(30);
    a.writeUInt32LE(0x04034b50,0);
    a.writeUInt16LE(20,4);
    a.writeUInt16LE(33,12);
    a.writeUInt32LE(sum,14);
    a.writeUInt32LE(data.length,18);
    a.writeUInt32LE(data.length,22);
    a.writeUInt16LE(name.length,26);
    local.push(a,name,data);
    const b = Buffer.alloc(46);
    b.writeUInt32LE(0x02014b50,0);
    b.writeUInt16LE(20,4);
    b.writeUInt16LE(20,6);
    b.writeUInt16LE(33,14);
    b.writeUInt32LE(sum,16);
    b.writeUInt32LE(data.length,20);
    b.writeUInt32LE(data.length,24);
    b.writeUInt16LE(name.length,28);
    b.writeUInt32LE(offset,42);
    central.push(b,name);
    offset += a.length + name.length + data.length;
    centralSize += b.length + name.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50,0);
  end.writeUInt16LE(contents.length,8);
  end.writeUInt16LE(contents.length,10);
  end.writeUInt32LE(centralSize,12);
  end.writeUInt32LE(offset,16);
  return Buffer.concat([...local,...central,end]);
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const output = process.argv[2] || fileURLToPath(new URL('../shidian-extension.zip',import.meta.url));
  writeFileSync(output,buildExtension(process.env.PUBLIC_ORIGIN || 'http://localhost:4317',process.env.SHIDIAN_RESOLVER_MODE));
  console.log(output);
}
