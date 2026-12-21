"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { EventEmitter, once } = require("node:events");
const { PassThrough } = require("node:stream");
const { createSshWorkspace } = require("../lib/ssh-workspace");

function request(proxy, url, { method = "GET", headers = {}, body = "" } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host:"127.0.0.1", port:proxy.listenPort, path:url, method,
      headers:{host:new URL(proxy.url).host,...headers}, agent:false }, res => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", chunk => { text += chunk; });
      res.on("error", reject);
      res.on("end", () => resolve({ status:res.statusCode, headers:res.headers, text }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

async function fixture(t, serve) {
  const target = http.createServer(serve);
  target.listen(0,"127.0.0.1");
  await once(target,"listening");
  const targetPort = target.address().port;
  const processes = [];
  // The fake ssh transports bytes to this ephemeral fixture only.
  const service = createSshWorkspace({ sshDir:path.join(os.tmpdir(),"mh-ssh-proxy-unused"),
    spawnProcess(_binary,args) {
      const child = new EventEmitter();
      child.stdout = new PassThrough(); child.stdin = new PassThrough(); child.stderr = new PassThrough();
      let socket, done = false;
      function close() {
        if (done) return;
        done = true; child.exitCode = 0;
        child.stdout.end(); child.stderr.end(); child.emit("close",0);
      }
      child.kill = () => { child.killed = true; socket?.destroy(); setImmediate(close); return true; };
      processes.push({child,args});
      if (args.includes("-W")) {
        assert.equal(args[args.indexOf("-W")+1],"127.0.0.1:" + targetPort);
        assert.equal(args.at(-1),"host.invalid");
        socket = net.connect(targetPort,"127.0.0.1");
        socket.on("error", () => {});
        socket.on("close",close);
        child.stdin.pipe(socket); socket.pipe(child.stdout);
      } else setImmediate(() => child.stdout.write("MH_SSH_READY\n"));
      return child;
    } });
  t.after(async () => {
    await service.closeAll();
    const ended = new Promise(resolve => target.close(resolve));
    target.closeAllConnections();
    await ended;
  });
  const { id } = await service.dispatch("POST","/api/ssh/connect",{host:"host.invalid"});
  const call = (action,data={}) => service.dispatch("POST","/api/ssh/"+action,{sessionId:id,...data});
  return { targetPort, processes, service, call, open: data => call("proxies/open",{targetPort,...data}) };
}

test("proxy streams through fixed SSH direct-tcpip, strips credentials and hop headers, and rewrites scoped redirects", {timeout:10000}, async t => {
  let received;
  const f = await fixture(t,(req,res) => {
    received = { path:req.url, headers:req.headers };
    if (req.url === "/dashboard/redirect") { res.writeHead(302,{Location:"/dashboard/home?tab=1"}); res.end(); return; }
    if (req.url === "/dashboard/out") { res.writeHead(302,{Location:"http://evil.invalid/"}); res.end(); return; }
    let body = "";
    req.on("data",b => { body += b; });
    req.on("end",() => {
      res.writeHead(201,{"x-real-header":"ok",Connection:"close, x-secret-hop","x-secret-hop":"stripped","set-cookie":"upstream=bad"});
      res.end(body);
    });
  });
  const proxy = await f.open({listenPort:0,pathPrefix:"/dashboard/"});
  assert.equal(proxy.pathPrefix,"/dashboard");
  assert.deepEqual(await f.call("proxies/list"),{proxies:[proxy]});
  assert.equal(f.processes.length,1);
  const res = await request(proxy,"/thing?a=x%2Fy",{method:"POST",body:"\u6d4b\u8bd5",headers:{
    Connection:"close, x-internal","x-internal":"secret-local",Cookie:"local=private",Authorization:"secret",
    Origin:new URL(proxy.url).origin }});
  assert.equal(res.status,201); assert.equal(res.text,"\u6d4b\u8bd5");
  assert.equal(received.path,"/dashboard/thing?a=x%2Fy"); assert.equal(received.headers.host,"127.0.0.1:"+f.targetPort);
  for (const key of ["cookie","authorization","x-internal","origin"]) assert.equal(received.headers[key],undefined);
  assert.equal(res.headers["x-secret-hop"],undefined); assert.equal(res.headers["set-cookie"],undefined);
  assert.equal(res.headers["x-real-header"],"ok");
  assert.equal((await request(proxy,"/redirect")).headers.location,"/home?tab=1");
  assert.equal((await request(proxy,"/out")).status,502);
  await f.call("proxies/close",{proxyId:proxy.id});
  await assert.rejects(request(proxy,"/"), /ECONNREFUSED/);
});

test("proxy rejects invalid prefixes, absolute targets, crossing origins, CONNECT and conflicting local listeners", {timeout:10000}, async t => {
  const f = await fixture(t,(_req,res) => res.end());
  await assert.rejects(f.open({pathPrefix:"/api/%2e%2e/hidden"}),/invalid_proxy_path_prefix/);
  const p = await f.open({});
  await assert.rejects(f.open({listenPort:p.listenPort}),/ssh_proxy_port_in_use/);
  for (const url of ["http://evil.invalid/p","//evil.invalid","/a/%2e%2e/b","/%252e%252e/q"]) {
    assert.equal((await request(p,url)).status,400);
  }
  assert.equal((await request(p,"/",{headers:{Host:"other.invalid"}})).status,403);
  assert.equal((await request(p,"/",{headers:{Origin:"http://localhost:7890"}})).status,403);
  const socket = net.connect(p.listenPort,"127.0.0.1");
  await once(socket,"connect"); socket.write("CONNECT other.invalid:80 HTTP/1.1\r\nHost: other.invalid\r\n\r\n");
  const [reply] = await once(socket,"data"); assert.match(reply.toString(),/405 Method Not Allowed/); socket.destroy();
  assert.equal(f.processes.length,1);
});

test("response arrives before upstream end and disconnect interrupts active streams and closes the listener", {timeout:10000}, async t => {
  const f = await fixture(t,(_req,res) => { res.writeHead(200,{"content-type":"text/event-stream"}); res.write("first\n"); });
  const p = await f.open({});
  const client = http.get({ host:"127.0.0.1", port:p.listenPort, headers:{host:new URL(p.url).host} });
  client.on("error",() => {});
  const [reply] = await once(client,"response");
  reply.on("error",() => {});
  const first = await once(reply,"data");
  assert.equal(first[0].toString(),"first\n");
  await f.call("disconnect");
  assert.ok(f.processes.every(({child}) => child.killed || child.exitCode === 0));
  await assert.rejects(request(p,"/"),/ECONNREFUSED/);
});

const chromePath = process.env.MH_CHROME_PATH || "C:/Program Files/Google/Chrome/Application/chrome.exe";
const playwrightPath = path.resolve(__dirname,"../../tools/node_modules/playwright-core");
test("upstream browser script cannot read or overwrite the desktop's non-HttpOnly cookie", {
  timeout:30000, skip: !fs.existsSync(chromePath) || !fs.existsSync(playwrightPath)
}, async t => {
  const f = await fixture(t,(_req,res) => {
    res.writeHead(200,{"content-type":"text/html; charset=utf-8"});
    res.end("<script>window.seenCookie=document.cookie;document.cookie='desktopMarker=proxyOnly; Path=/';document.cookie='poison=x;Domain=localhost;Path=/';</script>");
  });
  const p = await f.open({}), other = await f.open({});
  assert.notEqual(new URL(p.url).hostname,"127.0.0.1");
  assert.notEqual(new URL(p.url).hostname,new URL(other.url).hostname);
  const browser = await require(playwrightPath).chromium.launch({ executablePath:chromePath, headless:true,
    args:["--disable-background-networking","--disable-component-update","--no-proxy-server"] });
  t.after(() => browser.close());
  const ctx = await browser.newContext();
  const desktop = "http://127.0.0.1:12345/";
  await ctx.addCookies([{url:desktop,name:"desktopMarker",value:"desktopOnly",httpOnly:false},
    {url:"http://localhost:12345/",name:"localMarker",value:"hostOnly",httpOnly:false}]);
  const origins = [new URL(p.url).origin, new URL(other.url).origin];
  await ctx.route("**/*", route => origins.includes(new URL(route.request().url()).origin) ? route.continue() : route.abort());
  const page = await ctx.newPage();
  await page.goto(p.url);
  assert.equal(await page.evaluate(() => window.seenCookie),"");
  assert.equal(await page.evaluate(() => document.cookie),"desktopMarker=proxyOnly");
  assert.equal((await ctx.cookies(desktop))[0].value,"desktopOnly");
  assert.deepEqual((await ctx.cookies("http://localhost:12345/")).map(c => c.name),["localMarker"]);
  await page.goto(other.url);
  assert.equal(await page.evaluate(() => window.seenCookie),"");
});
