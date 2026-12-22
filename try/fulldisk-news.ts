// A critical alert while the disk is full: does a device hear it, does the den say why not?
import { openSync, writeSync, closeSync, rmSync } from "node:fs";
import { createECDH, randomBytes } from "node:crypto";
import { openDatabase } from "../src/core/database.ts";
import { startDen } from "../src/core/den.ts";
import { Notifications } from "../src/features/notifications/notifications.ts";
import { githubDriver } from "../src/drivers/github/index.ts";
const D=process.argv[2]!; const db=openDatabase(D+"/data");
let got=0; const srv=Bun.serve({port:5101,fetch(){got++;return new Response(null,{status:201})}});
const n=new Notifications({database:db,folder:D+"/data",url:new URL("https://den.example.com"),isPushService:()=>true});
const ec=createECDH("prime256v1");ec.generateKeys();
await n.push.register({endpoint:"http://localhost:5101/x",keys:{p256dh:ec.getPublicKey("base64url"),auth:randomBytes(16).toString("base64url")}} as any,"Phone");
let rep:any; const drv:any={id:"komodo",name:"Apps",run:(r:any,s:AbortSignal)=>{rep=r;return new Promise<void>(d=>s.addEventListener("abort",()=>d()))},changeApp:async()=>{}};
const ac=new AbortController(); const den=startDen({machines:[{id:"home",name:"Home server"}],drivers:[drv],database:db},ac.signal); n.start(den,[],ac.signal);
let errs=0; console.error=()=>{errs++}; process.on("unhandledRejection",()=>{errs++});
const al=(id:string)=>({id,source:"komodo",level:"critical",title:id,since:new Date().toISOString()});
rep({connection:{state:"connected"},machines:[{id:"home",online:true}],alerts:[al("before")]});
await Bun.sleep(37000); console.log("with space, pushes:",got);
const f=openSync(D+"/ballast","a");const b=Buffer.alloc(4096);try{for(;;)writeSync(f,b)}catch{}closeSync(f);
// use up what is left inside the WAL file
try{for(;;)db.run("INSERT INTO preferences VALUES (?, ?)",[crypto.randomUUID(),"x".repeat(3000)])}catch(e){console.log("full:",(e as any).code)}
rep({connection:{state:"connected"},alerts:[al("before"),al("The disk of Home server is full")]});
await Bun.sleep(50000);
console.log("disk full for 50 s, pushes:",got,"lines in the server log:",errs,"state:",JSON.stringify({c:den.state.read().connections,n:den.state.read().notifications}));
rmSync(D+"/ballast"); await Bun.sleep(15000); console.log("space again, pushes:",got);
ac.abort(); srv.stop(true); process.exit(0);
