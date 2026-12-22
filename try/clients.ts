import { connect } from "node:net";
const u="http://127.0.0.1:5100", h={origin:"https://den.example.com"};
const r=await fetch(u+"/api/login",{method:"POST",headers:h,body:JSON.stringify({password:"a long password"})});
const cookie=r.headers.get("set-cookie")!.split(";")[0]!;
const paths=["/api/events","/api/apps/logs?id="+encodeURIComponent("home-server/Jellyfin")+"&lines=500"];
const state=await (async()=>{const s=await fetch(u+"/api/events",{headers:{cookie}});const rd=s.body!.getReader();const t=new TextDecoder().decode((await rd.read()).value);await rd.cancel();return t})();
const app=/"apps":\[\{"id":"([^"]+)"/.exec(state)?.[1]; paths[1]="/api/apps/logs?id="+encodeURIComponent(app!)+"&lines=500"; console.log(app);
for(let i=0;i<6000;i++){
  const s=connect(5100,"127.0.0.1"); s.on("error",()=>{});
  s.write(`GET ${paths[i%2]} HTTP/1.1\r\nHost: x\r\nCookie: ${cookie}\r\n\r\n`);
  const ms=Math.random()*300; setTimeout(()=>i%3?s.destroy():s.resetAndDestroy(),ms);
  if(i%20==0) await Bun.sleep(60);
}
await Bun.sleep(1500); console.log("clients done", (await fetch(u+"/api/health")).status);
