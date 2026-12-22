import { mkdirSync, readdirSync, rmSync, statfsSync, statSync, writeFileSync, utimesSync, openSync, writeSync, closeSync } from "node:fs";
import { openDatabase, backUpDaily } from "../src/core/database.ts";
import { Operations } from "../src/core/operations.ts";
import { LiveState } from "../src/core/state.ts";
const D=process.argv[2]!, mode=process.argv[3]!;
const free=()=>{const s=statfsSync(D);return Math.round(s.bavail*s.bsize/1024)+"K free"};
const fill=(leave=0)=>{const f=openSync(D+"/ballast","a");const b=Buffer.alloc(4096);const s=()=>{const x=statfsSync(D);return x.bavail*x.bsize};try{while(s()>leave)writeSync(f,b)}catch{}closeSync(f)};
const op=(id:string)=>({title:"Restart "+id,action:"restart",target:{kind:"app" as const,id,name:id},timeoutMs:1000});
const list=()=>readdirSync(D+"/data",{recursive:true}).map(n=>n+" "+statSync(D+"/data/"+n).size);
if(mode==="backup"){
  const db=openDatabase(D+"/data");
  const ins=db.query("INSERT INTO operations VALUES (?, 'app','a','succeeded',?)");
  db.run("PRAGMA wal_autocheckpoint=50");for(let i=0;i<900;i++) ins.run(String(i),"x".repeat(1000));
  backUpDaily(db,D+"/data");
  utimesSync(D+"/data/backup/snakeden.sqlite",1,1);
  db.run("PRAGMA wal_checkpoint(TRUNCATE)");
  fill(700*1024);
  console.log("before the daily backup:",free(),list());
  try{backUpDaily(db,D+"/data")}catch(e){console.log("backup failed:",(e as any).code,String(e))}
  console.log("after it:",free(),list());
  try{db.run("INSERT INTO operations VALUES ('new','app','a','failed',?)",["y".repeat(9000)]);console.log("den can save")}catch(e){console.log("den can't save:",(e as any).code)}
}
if(mode==="start"){
  const db=openDatabase(D+"/data"); new Operations(db,new LiveState([],[])); db.close();
  fill(); console.log(free(),list());
  try{const d=openDatabase(D+"/data");console.log("opened");new Operations(d,new LiveState([],[]));console.log("started")}catch(e){console.log("can't start:",(e as any).code,String(e))}
}
if(mode==="end"){
  let db=openDatabase(D+"/data"); let st=new LiveState([],[]); let o=new Operations(db,st);
  const gate=Promise.withResolvers<void>();
  o.start(op("home/jellyfin"),async p=>{p.step("Restarting");await gate.promise});
  fill(); gate.resolve(); 
  const e=console.error; console.error=()=>{};
  await Bun.sleep(20);
  console.log("live:",st.read().operations[0]?.status,"| history page:",o.page({}).operations[0]?.status);
  rmSync(D+"/ballast");
  o.start(op("home/other"),async()=>{}); await Bun.sleep(20);
  console.log("space again, history:",o.page({}).operations.map(x=>x.title+" "+x.status));
  db.close(); db=openDatabase(D+"/data"); st=new LiveState([],[]); o=new Operations(db,st);
  console.log("after a planned restart:",st.read().operations.map(x=>x.title+" "+x.status+" "+(x.problem??"")));
}
if(mode==="unclean"){
  const p=Bun.spawnSync(["bun","-e",`import {openDatabase} from "/home/user/wt/r-changes/src/core/database.ts";import {Operations} from "/home/user/wt/r-changes/src/core/operations.ts";import {LiveState} from "/home/user/wt/r-changes/src/core/state.ts";const d=openDatabase("${D}/data");const o=new Operations(d,new LiveState([],[]));o.start({title:"x",action:"restart",target:{kind:"app",id:"a",name:"a"},timeoutMs:9999},()=>new Promise(()=>{}));process.kill(process.pid,"SIGKILL")`]);
  fill(); console.log(free(),list());
  try{const d=openDatabase(D+"/data");console.log("opened");new Operations(d,new LiveState([],[]));console.log("started")}catch(e){console.log("can't start:",(e as any).code,String(e))}
}
