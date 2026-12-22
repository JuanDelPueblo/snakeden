import { Database } from "bun:sqlite";
import { migrate } from "../src/core/database.ts";
import { Problem } from "../src/core/drivers.ts";
import { Operations } from "../src/core/operations.ts";
import { LiveState } from "../src/core/state.ts";
import { Inbox } from "../src/features/notifications/inbox.ts";
import { Watcher } from "../src/features/notifications/watcher.ts";
function den(db:Database){const log:string[]=[];let revision=0;const st=new LiveState([],[]);const o=new Operations(db,st);const inbox=new Inbox(db,{changed:c=>{revision=c.revision},push:(e,q)=>log.push((q?"quiet ":"loud ")+e.title)});const w=new Watcher(inbox,id=>o.page({targetId:id,targetKind:"automation"}).operations);return{st,o,inbox,w,log,rev:()=>revision}}
const mk=()=>{const d=new Database(":memory:",{strict:true});migrate(d);return d};
{ const d=den(mk()); const now=Date.now();
  d.o.start({title:"Restart Jellyfin",action:"restart",target:{kind:"app",id:"j",name:"Jellyfin"},timeoutMs:1e6},async()=>{throw new Problem("It didn't start.")}); await Bun.sleep(5);
  d.w.look(d.st.read(),now); const a=d.rev(); d.w.look(d.st.read(),now+5000); console.log("quiet inbox, bumps per look:",d.rev()-a);
  for(let i=0;i<2000;i++) d.inbox.save({key:"topic:x "+i,source:"topic:x",at:now+1000+i,level:"info",title:"m"} as any,"none",false);
  const b=d.rev(); for(let i=2;i<12;i++) d.w.look(d.st.read(),now+i*5000); console.log("2000 newer messages, bumps in 10 looks (50 s):",d.rev()-b,"failed change in the inbox:",!!d.inbox.find("operation:"+d.st.read().operations[0]!.id)); }
{ const db=mk(); const d=den(db);
  d.o.start({title:"Run Backup",action:"run",target:{kind:"automation",id:"b",name:"Backup"},timeoutMs:5},()=>new Promise(()=>{})); await Bun.sleep(15);
  d.w.look(d.st.read(),Date.now()); console.log(d.log);
  for(let i=0;i<20;i++){d.o.start({title:"Restart "+i,action:"restart",target:{kind:"app",id:"a"+i,name:"a"+i},timeoutMs:1e6},async()=>{});await Bun.sleep(1)}
  const e=den(db); const t=Date.now(); for(let i=0;i<60;i++) e.w.look(e.st.read(),t+i*5000);
  console.log("after the restart:",e.log,"inbox:",e.inbox.page({}).notifications.map(n=>n.title+" | read "+n.read),"history:",e.o.page({failed:true}).operations.map(o=>o.status)); }
