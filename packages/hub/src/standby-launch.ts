import { createHash } from "node:crypto";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { KuloHttpError } from "./core/errors.js";

const BUNDLE = fileURLToPath(new URL("../../env/dist/standby-bootstrap.mjs", import.meta.url));
export function standbyBundle() {
  if (!fs.existsSync(BUNDLE)) throw new KuloHttpError(503, "standby_missing", "主机缺少备用主机安装程序，请更新 Kulo。");
  const body = fs.readFileSync(BUNDLE);
  if (!body.length || body.length > 32 * 1024 * 1024) throw new KuloHttpError(503, "standby_invalid", "备用主机安装程序无效。");
  return { body, sha256: createHash("sha256").update(body).digest("hex") };
}

// The existing SSH channel supplies the expected bootstrap digest and a single-use
// download ticket over stdin. Neither a URL nor a shell command comes from the UI.
export const START_STANDBY_REMOTE = String.raw`
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),cp=require('node:child_process'),crypto=require('node:crypto');
(async()=>{
  let line='';
  for await(const b of process.stdin){line+=b;if(line.length>16384)throw Error();if(line.includes('\n'))break;}
  const {downloadTicket,bootstrapSha256,...o}=JSON.parse(line);
  const dir=path.join(os.homedir(),'.kulo');
  const check=(p,folder)=>{const st=fs.lstatSync(p);if(st.uid!==process.getuid()||(st.mode&63)||!(folder?st.isDirectory():st.isFile()))throw Error()};
  check(dir,true);
  const cfg=path.join(dir,'connection.json');check(cfg,false);
  const c=JSON.parse(fs.readFileSync(cfg,'utf8'));
  if(c.deviceId!==o.deviceId||(c.hubId||c.cluster?.hubId)!==o.hubId||!c.clientToken||!/^http:\/\/127\.0\.0\.1:\d+$/.test(o.tunnel))throw Error();
  const r=await fetch(new URL('/api/devices/standby-bootstrap.mjs',o.tunnel),{
    method:'POST',redirect:'error',headers:{authorization:'Bearer '+c.clientToken,'content-type':'application/json'},
    body:JSON.stringify({operationId:o.operationId,downloadTicket}),signal:AbortSignal.timeout(60000)
  });
  if(!r.ok||Number(r.headers.get('content-length'))>33554432)throw Error();
  const buf=Buffer.from(await r.arrayBuffer());
  if(!buf.length||buf.length>33554432||crypto.createHash('sha256').update(buf).digest('hex')!==bootstrapSha256)throw Error();
  const script=path.join(dir,'.standby-'+crypto.randomUUID()+'.mjs');
  try{
    fs.writeFileSync(script,buf,{mode:384,flag:'wx'});
    const child=cp.spawn(process.execPath,[script],{cwd:dir,detached:true,stdio:['ignore','ignore','ignore','ipc']});
    const started=new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>reject(Error()),25000);
      child.once('error',reject).once('exit',()=>reject(Error())).once('message',m=>{clearTimeout(timer);m==='accepted'?resolve():reject(Error());});
    });
    child.send(o);await started;
    if(child.connected)child.disconnect();child.unref();console.log('KULO-STANDBY-LAUNCHED');
  }finally{fs.rmSync(script,{force:true});}
})().catch(()=>{process.exitCode=1});
`;
