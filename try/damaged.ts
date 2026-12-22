import { mkdtempSync, truncateSync, openSync, writeSync, closeSync, utimesSync, statSync } from "node:fs"; import { Database } from "bun:sqlite";
import { openDatabase, backUpDaily } from "../src/core/database.ts"; import { Operations } from "../src/core/operations.ts"; import { LiveState } from "../src/core/state.ts";
for (const how of ["empty","header","middle"]) { const f=mkdtempSync(process.argv[2]+"/d-"); let db=openDatabase(f);
 for(let i=0;i<300;i++) db.query("INSERT INTO operations VALUES (?, 'app','a','failed',?)").run(String(i),JSON.stringify({id:String(i),x:"y".repeat(900)}));
 backUpDaily(db,f); const b=f+"/backup/snakeden.sqlite"; utimesSync(b,1,1); db.close(); const p=f+"/snakeden.sqlite";
 if(how==="empty") truncateSync(p,0); else { const fd=openSync(p,"r+"); writeSync(fd,Buffer.alloc(8192,0xff),0,8192,how==="header"?0:Math.floor(statSync(p).size/8192)*4096); closeSync(fd); }
 try{ db=openDatabase(f); console.log(how,"opens"); try{new Operations(db,new LiveState([],[]));console.log(how,"den starts")}catch(e){console.log(how,"operations:",String(e))}; try{backUpDaily(db,f)}catch(e){console.log(how,"backup refused:",String(e))} }catch(e){console.log(how,"open:",String(e))}
 using c=new Database(b,{readonly:true}); console.log(how,"backup has",c.query("SELECT count(*) n FROM operations").get()); }
