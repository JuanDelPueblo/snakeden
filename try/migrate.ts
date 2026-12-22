import { Database } from "bun:sqlite";
import { mkdtempSync } from "node:fs";
import { openDatabase } from "../src/core/database.ts";
const S = process.argv[2]!;
const dump=(d:Database)=>JSON.stringify(d.query("SELECT type,name,sql FROM sqlite_master ORDER BY name").all());
const fresh=openDatabase(mkdtempSync(S+"/m-"));
for (const c of ["cb1d1d9","5b60c8c","9523bdf","175416e"]) {
  const old=await import(`./db-${c}.ts`);
  const f=mkdtempSync(S+"/m-");
  const d=old.openDatabase(f) as Database;
  d.query("INSERT INTO operations VALUES ('1','app','a','failed','{}')").run();
  const v=d.query("PRAGMA user_version").get();
  d.close();
  const n=openDatabase(f);
  console.log(c,v,"same schema",dump(n)===dump(fresh),n.query("SELECT count(*) n FROM operations").get(), n.query("PRAGMA integrity_check").get(), n.query("PRAGMA user_version").get());
  if(dump(n)!==dump(fresh)) console.log(dump(n), "\n", dump(fresh));
}
console.log("busy", fresh.query("PRAGMA busy_timeout").get(), fresh.query("PRAGMA synchronous").get());
