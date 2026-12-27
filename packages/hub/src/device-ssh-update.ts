import type { DeviceSshRecord } from "./device-ssh.js";
import { KuloHttpError } from "./core/errors.js";

export const SSH_UPGRADE_MARKER = "KULO-SSH-UPGRADE-OK";

/** Self-contained remote Node script invoked over stdin JSON (never CLI args for secrets). */
export const UPGRADE_PEER_REMOTE = [
  "const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),crypto=require('node:crypto'),cp=require('node:child_process');",
  "function rl(){return new Promise((res,rej)=>{let b='',d=false;const end=(fn,v)=>{if(!d){d=true;clearTimeout(t);fn(v);}};",
  "const t=setTimeout(()=>{process.stdin.destroy();end(rej,new Error('读取升级参数超时。'));},10000);",
  "process.stdin.on('data',c=>{if(d)return;b+=c.toString('utf8');if(Buffer.byteLength(b,'utf8')>16384){process.stdin.destroy();end(rej,new Error('升级参数过长。'));return;}const i=b.indexOf('\\n');if(i!==-1)end(res,b.slice(0,i).replace(/\\r$/,''));});",
  "process.stdin.once('end',()=>b.trim()?end(res,b.trim()):end(rej,new Error('未收到升级参数。')));",
  "process.stdin.once('error',e=>end(rej,e));process.stdin.resume();});}",
  "const sha=b=>crypto.createHash('sha256').update(b).digest('hex');",
  "const alive=id=>{if(!id||!Number.isSafeInteger(id)||id<=0)return false;try{process.kill(id,0);return true;}catch(e){return e&&e.code==='EPERM';}};",
  "(async()=>{",
  "  const cfg=JSON.parse(await rl());",
  "  if(!cfg||typeof cfg.hubUrl!=='string'||typeof cfg.clientToken!=='string'||!/^[a-f0-9]{64}$/.test(cfg.expectedSha256||''))throw new Error('升级参数无效。');",
  "  const hdrs={authorization:'Bearer '+cfg.clientToken};",
  "  const r=await fetch(new URL('/api/devices/peer-bundle',cfg.hubUrl),{redirect:'error',headers:hdrs,signal:AbortSignal.timeout(60000)});",
  "  if(!r.ok)throw new Error('下载运行包失败：HTTP '+r.status);",
  "  const buf=Buffer.from(await r.arrayBuffer());",
  "  if(!buf.length||buf.length>32*1024*1024)throw new Error('运行包大小异常。');",
  "  if(sha(buf)!==cfg.expectedSha256)throw new Error('运行包 SHA-256 校验失败。');",
  "  const kuloDir=path.join(os.homedir(),'.kulo'),rtDir=path.join(kuloDir,'runtime'),entry=path.join(rtDir,'peer.mjs');",
  "  const cfgPath=path.join(kuloDir,'connection.json'),pidFile=path.join(kuloDir,'peer.pid'),logFile=path.join(kuloDir,'peer.log');",
  "  fs.mkdirSync(rtDir,{recursive:true,mode:0o700});",
  "  const staged=path.join(rtDir,'.peer-next-'+crypto.randomUUID()+'.mjs');",
  "  try{",
  "    fs.writeFileSync(staged,buf,{mode:0o600});",
  "    const chk=cp.spawnSync(process.execPath,['--check',staged],{stdio:'pipe',timeout:20000});",
  "    if(chk.status!==0)throw new Error('运行包语法校验失败。');",
  "    if(cfg.depsSha256){",
  "      if(!/^[a-f0-9]{64}$/.test(cfg.depsSha256))throw new Error('依赖脚本摘要无效。');",
  "      const dr=await fetch(new URL('/api/devices/peer-deps.cjs',cfg.hubUrl),{redirect:'error',headers:hdrs,signal:AbortSignal.timeout(30000)});",
  "      if(!dr.ok)throw new Error('下载依赖脚本失败：HTTP '+dr.status);",
  "      const db=Buffer.from(await dr.arrayBuffer());",
  "      if(!db.length||db.length>1024*1024||sha(db)!==cfg.depsSha256)throw new Error('依赖脚本校验失败。');",
  "      const ir=cp.spawnSync(process.execPath,['-e',db.toString('utf8'),rtDir],{stdio:'pipe',timeout:300000});",
  "      if(ir.status!==0)throw new Error('运行依赖更新失败。');",
  "    }",
  "    if(fs.existsSync(entry)){try{fs.copyFileSync(entry,path.join(rtDir,'.peer.mjs.prev'));}catch{}}",
  "    fs.renameSync(staged,entry);",
  "  }catch(e){try{fs.rmSync(staged,{force:true});}catch{}throw e;}",
  "  let oldPid=0;try{oldPid=Number(fs.readFileSync(pidFile,'utf8').trim());}catch{}",
  "  if(oldPid>0&&oldPid!==process.pid&&alive(oldPid)){",
  "    try{process.kill(oldPid,'SIGTERM');}catch{}",
  "    const end=Date.now()+5000;while(alive(oldPid)&&Date.now()<end)await new Promise(x=>setTimeout(x,100));",
  "  }",
  "  const fd=fs.openSync(logFile,'a',0o600);",
  "  try{",
  "    const c=cp.spawn(process.execPath,[entry,'start','--config',cfgPath],{detached:true,stdio:['ignore',fd,fd],windowsHide:true,env:{...process.env,KULO_PEER_CONFIG:cfgPath}});",
  "    c.unref();",
  "  }finally{fs.closeSync(fd);}",
  `  console.log('${SSH_UPGRADE_MARKER}');`,
  "})().catch(e=>{console.error(e&&e.message?e.message:String(e));process.exitCode=1;});",
].join("\n");

export interface RunLegacySshUpgradeInput {
  record: DeviceSshRecord;
  clientToken: string;
  expectedSha256: string;
  depsSha256?: string;
  signal?: AbortSignal;
  command: string;
  redact: (text: string, secret?: string) => string;
  runSsh: (
    cmd: string,
    opts: { timeoutMs: number; input: string; rawInput: true; signal?: AbortSignal },
  ) => Promise<{ exitCode: number | null; stdout: string; stderr: string }>;
}

export async function runLegacySshPeerUpgrade(input: RunLegacySshUpgradeInput): Promise<void> {
  const hubUrl = `http://127.0.0.1:${input.record.remotePort}`;
  const payload = JSON.stringify({
    hubUrl,
    clientToken: input.clientToken,
    expectedSha256: input.expectedSha256,
    ...(input.depsSha256 ? { depsSha256: input.depsSha256 } : {}),
  });
  const res = await input.runSsh(input.command, {
    timeoutMs: 330_000,
    input: `${payload}\n`,
    rawInput: true,
    signal: input.signal,
  });
  if (res.exitCode !== 0 || !res.stdout.includes(SSH_UPGRADE_MARKER)) {
    const raw = `${res.stderr}\n${res.stdout}`.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(-3).join(" ").slice(0, 400);
    const msg = input.redact(raw || `SSH 升级命令退出（${res.exitCode ?? "未知"}）。`, input.clientToken);
    throw new KuloHttpError(500, "device_ssh_upgrade_failed", msg);
  }
}
