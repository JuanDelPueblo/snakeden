import { openDatabase } from "../src/core/database.ts"; import { mkdtempSync } from "node:fs";
import { Accepted } from "../src/drivers/github/accepted.ts";
const d=openDatabase(mkdtempSync(process.argv[2]+"/y-")); const a=new Accepted(d); a.begin({update:{id:"warm"}} as any);
process.stderr.write("MARK-BEGIN\n"); a.begin({update:{id:"x"}} as any); process.stderr.write("MARK-PUT-WOULD-GO-OUT\n");
