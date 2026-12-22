import { openSync, writeSync, closeSync, rmSync } from "node:fs";
import { openDatabase } from "../src/core/database.ts";
import { Operations } from "../src/core/operations.ts";
import { LiveState } from "../src/core/state.ts";
import { fakeGithub, token } from "../src/drivers/github/fake-github.ts";
import { githubDriver } from "../src/drivers/github/index.ts";
const D=process.argv[2]!; const db=openDatabase(D+"/data"); console.error=()=>{};
const c=(i:string)=>`services:\n  app:\n    image: ${i}\n`;
const gh=await fakeGithub("Example/homelab",{"films/compose.yaml":c("jellyfin/jellyfin:10.11.4")});
const pr=await (gh as any).propose(12,{files:{"films/compose.yaml":c("jellyfin/jellyfin:10.11.5")}});
const state:any={}; const drv=githubDriver({repo:"Example/homelab",token,bot:"renovate[bot]",database:db,api:gh.api},5);
const ac=new AbortController(); void drv.run(u=>Object.assign(state,u),ac.signal);
while(!state.updates?.length) await Bun.sleep(20);
const u=state.updates[0]; const st=new LiveState([],[]); const o=new Operations(db,st);
const fill=()=>{const f=openSync(D+"/ballast","a");const b=Buffer.alloc(4096);try{for(;;)writeSync(f,b)}catch{}closeSync(f);try{for(;;)db.run("INSERT INTO preferences VALUES (?, ?)",[crypto.randomUUID(),"x".repeat(3000)])}catch(e){}};
const run=async(title:string,f:(p:any)=>Promise<void>)=>{o.start({title,action:"update",target:{kind:"app",id:"home/jellyfin",name:"Jellyfin"},timeoutMs:1e6},f);while(st.read().operations[0]!.status==="running")await Bun.sleep(20);const x=st.read().operations[0]!;console.log(title,"->",x.status,x.problem??"",x.steps.map(s=>s.title+":"+s.status))};
if(process.argv[3]==="before"){ fill(); await run("Update Jellyfin, disk full",p=>drv.acceptUpdate(u,p)); await Bun.sleep(1500); console.log("connection:",state.connection); }
else { await run("Update Jellyfin, disk fills while Komodo downloads",async p=>{ await drv.acceptUpdate(u,p); p.step("Starting the new version"); fill(); drv.updateArrived(u.id); p.step("Checking that it's healthy"); }); }
ac.abort(); await gh.stop(); process.exit(0);
