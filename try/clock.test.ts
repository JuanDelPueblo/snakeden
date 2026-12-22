// setSystemTime does not reach the native clock behind randomUUIDv7, so give it the same time.
const uuid = Bun.randomUUIDv7.bind(Bun); (Bun as any).randomUUIDv7 = () => uuid("hex", Date.now());
import { Database } from "bun:sqlite";
import { setSystemTime, test } from "bun:test";
import { mkdtempSync, copyFileSync, rmSync, readdirSync } from "node:fs";
import { migrate, openDatabase } from "../src/core/database.ts";
import { openDatabase as openOld } from "./db-9523bdf.ts";
import { Problem } from "../src/core/drivers.ts";
import { Operations } from "../src/core/operations.ts";
import { LiveState } from "../src/core/state.ts";
import { Inbox } from "../src/features/notifications/inbox.ts";
import { Watcher } from "../src/features/notifications/watcher.ts";
function den(db:Database){const log:string[]=[];const st=new LiveState([{id:"home",name:"Home"}],[{id:"komodo",name:"Apps",run:async()=>{},changeApp:async()=>{}} as any]);const o=new Operations(db,st);const inbox=new Inbox(db,{changed:()=>{},push:(e,q)=>log.push((q?"quiet ":"loud ")+e.title)});const w=new Watcher(inbox,id=>o.page({targetId:id,targetKind:"automation"}).operations);return{st,o,inbox,w,log}}
const settle=async()=>{for(let i=0;i<20;i++)await Promise.resolve()};
const op=(t:string)=>({title:t,action:"restart",target:{kind:"app" as const,id:"home/jellyfin",name:"Jellyfin"},timeoutMs:1e9});
for (const ahead of [0, 24*3600e3]) test("ahead "+ahead, async()=>{
  const db=new Database(":memory:",{strict:true});migrate(db); const real=Date.parse("2026-12-10T12:00:00Z");
  setSystemTime(new Date(real+ahead)); let d=den(db);
  d.o.start(op("Restart Jellyfin (fails)"),async()=>{throw new Problem("no")}); await settle();
  setSystemTime(new Date(real+3600e3)); d=den(db); // clock right again, an hour later
  d.o.start(op("Restart Jellyfin (works)"),async()=>{}); await settle();
  const t=real+2*3600e3; setSystemTime(new Date(t));
  d.st.report("komodo",{connection:{state:"connected"},machines:[{id:"home",online:true}],alerts:[{id:"a",source:"komodo",level:"critical",title:"Jellyfin stopped",appId:"home/jellyfin",since:new Date(t).toISOString()}]});
  for(let i=0;i<30;i++)d.w.look(d.st.read(),t+i*5000);
  console.log("ahead by hours:",ahead/3600e3,"last change on the page:",d.st.read().operations[0]!.title,"| pushes:",d.log.filter(x=>x.includes("stopped")),"| in inbox:",d.inbox.page({}).notifications.map(n=>n.title));
  setSystemTime();
});
test("rollback",async()=>{ const f=mkdtempSync(process.env.S+"/r-"); let db=openOld(f) as Database; let o=new Operations(db,new LiveState([],[]));
  o.start({...op("Update SnakeDen to 2.0")},p=>{p.step("Starting the new version",{restartsDen:true});return new Promise(()=>{})}); db.close();
  const n=openDatabase(f); n.close(); // the new version changes the tables and then fails
  for(const x of readdirSync(f)) if(x.startsWith("snakeden.sqlite")) rmSync(f+"/"+x);
  copyFileSync(f+"/backup/snakeden-before-update.sqlite",f+"/snakeden.sqlite");
  db=openOld(f) as Database; const st=new LiveState([],[]); new Operations(db,st); console.log("older version, put back as documented:",st.read().operations.map(x=>x.title+" "+x.status)); });
