import { mkdtempSync, rmSync, readdirSync, utimesSync, copyFileSync } from "node:fs";
import { Database } from "bun:sqlite";
import { openDatabase, backUpDaily } from "../src/core/database.ts";
import { Operations } from "../src/core/operations.ts";
import { LiveState } from "../src/core/state.ts";
const S=process.argv[2]!;
// 1. the database is gone, the backup is two days old
{ const f=mkdtempSync(S+"/l-"); let db=openDatabase(f);
  for(let i=0;i<50;i++) db.query("INSERT INTO operations VALUES (?, 'app','a','failed','{}')").run(String(i));
  backUpDaily(db,f); db.close();
  utimesSync(f+"/backup/snakeden.sqlite",Date.now()/1000-90000,Date.now()/1000-90000);
  for(const n of readdirSync(f)) if(n.startsWith("snakeden.sqlite")) rmSync(f+"/"+n);
  const count=()=>{using c=new Database(f+"/backup/snakeden.sqlite",{readonly:true});return c.query("SELECT count(*) n FROM operations").get()};
  console.log("backup before start",count()); db=openDatabase(f); backUpDaily(db,f); console.log("backup after one start",count(), readdirSync(f+"/backup")); db.close(); }
// 2. SnakeDen updates itself, the new one fails, the person goes back as documented
{ const f=mkdtempSync(S+"/l-"); let db=openDatabase(f); let o=new Operations(db,new LiveState([],[]));
  o.start({title:"Update SnakeDen to 2.0",action:"update",target:{kind:"app",id:"home/snakeden",name:"SnakeDen"},timeoutMs:1e6},p=>{p.step("Starting the new version",{restartsDen:true});return new Promise(()=>{})});
  // the same den starts again: a power cut, or the old image put back
  const st=new LiveState([],[]); new Operations(db,st);
  console.log("old den again:",JSON.stringify(st.read().operations[0])); }
// 3. a long change that is interrupted, with 20 newer ones
{ const f=mkdtempSync(S+"/l-"); let db=openDatabase(f); let o=new Operations(db,new LiveState([],[]));
  o.start({title:"Run Backup",action:"run",target:{kind:"automation",id:"backup",name:"Backup"},timeoutMs:1e6},()=>new Promise(()=>{}));
  for(let i=0;i<20;i++){o.start({title:"Restart "+i,action:"restart",target:{kind:"app",id:"a"+i,name:"a"+i},timeoutMs:1e6},async()=>{});await Bun.sleep(1)}
  const st=new LiveState([],[]); const o2=new Operations(db,st);
  console.log("interrupted in state:",st.read().operations.some(x=>x.status==="interrupted"),"in the history:",o2.page({failed:true}).operations.map(x=>x.title+" "+x.status)); }
// 4. locked
{ const f=mkdtempSync(S+"/l-"); const db=openDatabase(f); const other=new Database(f+"/snakeden.sqlite"); 
  const st=new LiveState([],[]); const o=new Operations(db,st); console.error=()=>{};
  const g=Promise.withResolvers<void>();
  o.start({title:"Restart Jellyfin",action:"restart",target:{kind:"app",id:"j",name:"j"},timeoutMs:1e6},()=>g.promise);
  other.run("BEGIN IMMEDIATE"); g.resolve(); await Bun.sleep(5); 
  try{openDatabase(f);console.log("second open ok")}catch(e){console.log("start while locked:",String(e))}
  other.run("ROLLBACK");
  const s2=new LiveState([],[]); new Operations(db,s2); console.log("live",st.read().operations[0]!.status,"after restart",s2.read().operations[0]!.status); }
// 5. clock was a year ahead
{ const f=mkdtempSync(S+"/l-"); const db=openDatabase(f); const real=Date.now; 
  const st=new LiveState([],[]); let o=new Operations(db,st);
  const id=Bun.randomUUIDv7("hex",Date.now()+3e10);
  db.query("INSERT INTO operations VALUES (?, 'app','a','succeeded',?)").run(id,JSON.stringify({id,title:"future",status:"succeeded",steps:[],target:{kind:"app",id:"a",name:"a"},startedAt:""}));
  o=new Operations(db,st); o.start({title:"now",action:"r",target:{kind:"app",id:"a",name:"a"},timeoutMs:1e6},async()=>{}); await Bun.sleep(5);
  console.log("newest first:",st.read().operations.map(x=>x.title)); }
