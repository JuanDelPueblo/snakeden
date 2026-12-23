// Serves the built demo as other pages hold it: below another address, in a frame that allows it little, and
// with a policy that lets it load nothing but its own files.
const port = Number(process.env.PORT);
const policy = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src data:",
].join("; ");

const frame = (rights: string) =>
  new Response(
    `<!doctype html>
<meta name="viewport" content="width=device-width">
<title>A page around the demo</title>
<style>body { margin: 0 } iframe { display: block; border: 0; width: 100%; height: 100dvh }</style>
<iframe src="/some/page/index.html" sandbox="${rights}"></iframe>`,
    { headers: { "Content-Type": "text/html; charset=utf-8" } },
  );

Bun.serve({
  port,
  hostname: "localhost",
  routes: {
    "/framed": () => frame("allow-scripts"),
    "/framed-same-origin": () => frame("allow-scripts allow-same-origin"),
    "/some/page/:file": async ({ params }) => {
      const file = Bun.file(`dist-demo/${params.file || "index.html"}`);
      return (await file.exists())
        ? new Response(file, { headers: { "Content-Security-Policy": policy } })
        : new Response("Not found", { status: 404 });
    },
  },
  fetch: () => new Response("Not found", { status: 404 }),
});
