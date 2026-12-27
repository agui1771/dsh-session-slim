// 用 dsh 自己的格式校验器验一个 session.v4.jsonl.zstd 是否合法
import { readFileSync } from 'node:fs';
import * as zlib from 'node:zlib';
// 自己找内核的格式校验器 —— 不写死 node 版本目录，换容器/换版本也认。
import { existsSync, readdirSync } from 'node:fs'
function findCatalog() {
  const cands = []
  if (process.env.DSH_CATALOG) cands.push(process.env.DSH_CATALOG)
  const optDirs = [process.env.DSH_ROOTFS ? `${process.env.DSH_ROOTFS}/opt` : null,
    process.env.HOME ? `${process.env.HOME}/../opt` : null,
    '/opt', '/usr/lib', '/usr/local/lib'].filter(Boolean)
  for (const base of optDirs) {
    let names = []
    try { names = readdirSync(base) } catch { continue }
    for (const n of names) {
      if (!/^node/.test(n) && base !== '/opt') continue
      cands.push(`${base}/${n}/lib/node_modules/@deepseek-ai/dsh-session-format-catalog/lib/index.js`)
      cands.push(`${base}/${n}/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-session-format-catalog/lib/index.js`)
    }
  }
  for (const p of cands) if (p && existsSync(p)) return p
  return null
}
const CATALOG = findCatalog()
if (!CATALOG) {
  console.error('✗ 找不到 dsh 的格式校验器（dsh-session-format-catalog）。')
  console.error('  试过这些地方：/opt、$HOME/../opt、/usr/lib、/usr/local/lib 下的 node-*/lib/node_modules/@deepseek-ai/')
  console.error('  可以手工指定：DSH_CATALOG=<路径>/dsh-session-format-catalog/lib/index.js node 验会话.mjs <会话文件>')
  process.exit(3)
}
const { sessionFormatCatalog } = await import(CATALOG)

const file = process.argv[2];
const src = readFileSync(file);
const ZM=4247762216;
function scan(buf){const fr=[];let o=0;while(o<buf.length){const st=o;if(buf.length-o<4)break;if(buf.readUInt32LE(o)!==ZM)throw new Error('bad magic '+o);o+=4;const d=buf.readUInt8(o);o+=1;if((d&24)!==0)throw new Error('reserved hdr bit');const csf=d>>>6,ss=(d&32)!==0,ck=(d&4)!==0,df=d&3;const db=df===3?4:df;const cb=csf===0?(ss?1:0):1<<csf;o+=(ss?0:1)+db+cb;for(;;){if(buf.length-o<3)return fr;const bh=buf.readUIntLE(o,3);o+=3;const last=bh&1,bt=(bh>>>1)&3,bs=bh>>>3;if(bt===3)throw new Error('reserved block');o+=bt===1?1:bs;if(last)break;}if(ck)o+=4;fr.push({start:st,end:o});}return fr;}
const fw=scan(src);
const rows=[];
for(let i=0;i<fw.length;i++){
  const end=fw[i].end;
  const out=zlib.zstdDecompressSync(src.subarray(fw[i].start,end)).toString('utf8');
  for(const l of out.split('\n')) if(l.trim()) rows.push(JSON.parse(l));
}
console.log('帧',fw.length,'行',rows.length);
const header=rows[0];
console.log('header',JSON.stringify(header));
const d=sessionFormatCatalog.readHeader(header);
console.log('status:',d.status);
if(d.status!=='current'){console.log(JSON.stringify(d).slice(0,400));process.exit(2);}
const restore=sessionFormatCatalog.createRestore(header,{recovery:'strict',validation:'current'});
for(const r of rows.slice(1)) restore.decodeRow(r);
const cur=restore.finish();
console.log('OK 事件数',cur.events.length,'继承',cur.inheritedEventCount);
const types={};for(const e of cur.events) types[e.type]=(types[e.type]||0)+1;
console.log(types);
