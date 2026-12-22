import { sleep } from "../src/drivers/komodo/time.ts";
import { heapStats } from "bun:jsc";
const signal=new AbortController().signal;
const show=(i:number)=>{Bun.gc(true);const h=heapStats();console.log(i,"rss",Math.round(process.memoryUsage.rss()/1e6),"heap",Math.round(h.heapSize/1e6),"signals",h.objectTypeCounts.AbortSignal)};
show(0);
for(let i=1;i<=120000;i++){const p=new AbortController();await sleep(0.01,AbortSignal.any([signal,p.signal]));if(i%40000===0)show(i)}
