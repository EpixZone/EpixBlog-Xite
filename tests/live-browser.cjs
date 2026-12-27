// Run with Playwright and Chromium: node --test tests/live-browser.cjs
const assert = require("node:assert/strict");
const path = require("node:path");
const {test, before, after} = require("node:test");
const tools = process.env.EPIX_BROWSER_TEST_TOOLS;
const {chromium} = require(tools ? path.join(tools, "playwright") : "playwright");

let browser;
before(async () => { browser = await chromium.launch(); });
after(async () => { await browser?.close(); });

// The outer page stands in for the local node. The app uses the real wrapper
// protocol, including EpixFrame's visibility, reconnect and file listeners.
function mount(thread) {
  const frame = document.createElement("iframe");
  const site = {address:"epix1blog", settings:{own:!thread}, content:{modified:0}};
  const posts = [{post_id:1, title:"First post", body:"Hello", date_published:1759201207, votes:0, comments:0}];
  const comments = [];
  const send = (cmd, params) => frame.contentWindow.postMessage({cmd, params}, location.origin);
  const draft = {title:"Blog", post:structuredClone(posts), next_post_id:2};
  window.blog = {posts, comments, send, draft, title:draft.title, starts:0, reads:0, signed:0};
  function query(sql) {
    blog.reads++;
    if (sql.startsWith("SELECT key, value")) return [{key:"title", value:blog.title}];
    if (sql.startsWith("SELECT post.*, COUNT(")) return posts.slice(0,16);
    if (sql.startsWith("SELECT *,")) return posts;
    if (sql.startsWith("SELECT comment.*, post.title")) return comments.slice(0,3);
    if (sql.startsWith("SELECT comment.*,")) return comments;
    return [];
  }
  addEventListener("message", ({source, origin, data:{cmd,id,params}}) => {
    if (source !== frame.contentWindow || origin !== location.origin) return;
    if (cmd === "innerReady") {
      blog.starts++;
      send("wrapperOpenedWebsocket");
      // Peer announcements can arrive before the first siteInfo response.
      return send("setSiteInfo", {address:site.address, event:["file_done", "data/data.json"]});
    }
    let result = cmd === "dbQuery" ? query(params[0]) :
      ({siteInfo:site, serverInfo:{language:"en"}, fileGet:'{}', fileList:[], fileWrite:"ok", wrapperPrompt:"test"}[cmd] || {});
    if (cmd === "fileGet" && params[0] === "data/data.json") result = JSON.stringify(draft);
    if (cmd === "fileWrite" && params[0] === "data/data.json") {
      Object.assign(draft, JSON.parse(decodeURIComponent(escape(atob(params[1])))));
    }
    if (cmd === "sitePublish" || cmd === "siteSign") {
      blog.signed++;
      blog.title = draft.title;
      posts[0].title = draft.post[0].title;
      result = "ok";
    }
    source.postMessage({cmd:"response",to:id,result},origin);
  });
  frame.src = "/index.html" + (thread ? "?Post:1" : "");
  document.body.append(frame);
}

async function open(t, thread) {
  const width = thread ? 390 : 1280;
  const page = await browser.newPage({viewport:{width,height:820}, hasTouch:thread, isMobile:thread});
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  t.after(async () => {
    assert.equal(await page.evaluate(() => blog.starts), 1);
    await page.close();
    assert.deepEqual(errors, []);
  });
  page.setDefaultTimeout(6000);
  await page.route("**/*", route => {
    const {origin, pathname} = new URL(route.request().url());
    if (origin !== "http://localhost") return route.abort();
    if (pathname === "/") return route.fulfill({contentType:"text/html", body:
      '<meta name="viewport" content="width=device-width"><style>body{margin:0}iframe{border:0;width:100vw;height:100vh}</style><body>'});
    if (!/^\/(index\.html|(?:css|img|js)\/[\w./-]+)$/.test(pathname)) return route.abort();
    return route.fulfill({path:path.join(__dirname,"..",pathname)});
  });
  await page.goto("http://localhost/");
  await page.evaluate(mount, thread);
  const f = page.frameLocator("iframe");
  await f.locator("body.loaded").waitFor();
  return {page, f};
}

test("post list updates and removals preserve an open editor and reconcile on cancel", async t => {
  const {page, f} = await open(t, false);
  await f.locator("#post_1 > .editable-edit").click();
  const editor = f.locator('#post_1 textarea.editor[aria-label="Title"]');
  await editor.fill("My unsaved title");
  const reads = await page.evaluate(() => {
    blog.posts[0].title = "Changed remotely";
    blog.posts.unshift({...blog.posts[0], post_id:2, title:"Just in"});
    blog.send("setSiteInfo",{event:["site_done"]});
    return blog.reads;
  });
  await page.waitForFunction(n => blog.reads >= n + 3, reads);
  assert.equal(await editor.inputValue(), "My unsaved title");
  await f.locator(".editbar .cancel").click();
  await f.locator("#post_2").waitFor();
  const titles = f.locator(".posts .post:not(.template) .title");
  assert.deepEqual(await titles.allTextContents(), ["Just in","Changed remotely"]);
  await page.evaluate(() => {
    blog.posts.shift();
    blog.send("setSiteInfo",{event:["file_deleted","data/users/test.epix/posts.json"]});
  });
  await f.locator("#post_2").waitFor({state:"detached"});
  assert.deepEqual(await titles.allTextContents(), ["Changed remotely"]);
});

test("a thread catches up after reconnect without losing a draft or reloading", async t => {
  const {page, f} = await open(t, true);
  const draft = f.locator(".comment-textarea");
  await draft.evaluate(el => { el.value = "Unsent reply"; });
  await page.evaluate(() => {
    blog.send("wrapperClosedWebsocket");
    blog.comments.push({post_id:7, blog_post_id:1, body:"Remote reply", date_added:1759201209,
      directory:"users/reader.epix", post_title:"First post"});
    blog.send("wrapperOpenedWebsocket");
  });
  const reply = f.locator('[id="comment_7_reader.epix"] .comment-body');
  await reply.waitFor();
  assert.equal((await reply.innerText()).trim(), "Remote reply");
  await page.evaluate(() => {
    blog.comments.length = 0;
    blog.send("setSiteInfo",{event:["file_done","data/users/reader.epix/comments.json"]});
  });
  await reply.waitFor({state:"detached"});
  assert.equal(await draft.inputValue(), "Unsent reply");
});

test("an owner save survives the previous signed snapshot until publication", async t => {
  const { page, f } = await open(t, false);
  await f.locator(".left > .editable-edit").click();
  await f.locator('.left textarea[aria-label="Title"]').fill("My local blog");
  await f.locator(".editbar .save").click();
  await page.waitForFunction(() => blog.draft.title === "My local blog");
  await f.locator("#post_1 > .editable-edit").click();
  await f.locator('#post_1 textarea.editor[aria-label="Title"]').fill("Saved locally");
  await f.locator(".editbar .save").click();
  await page.waitForFunction(() => blog.draft.post[0].title === "Saved locally");
  await page.evaluate(() => {
    blog.posts[0].votes = 3;
    blog.send("wrapperOpenedWebsocket");
  });
  await f.locator("#post_1 .like .num").filter({hasText:"3"}).waitFor();
  const title = f.locator("#post_1 .title");
  assert.equal(await title.innerText(), "Saved locally");
  assert.equal(await f.locator(".left h1").innerText(), "My local blog");
  assert.deepEqual(await page.evaluate(() => [blog.signed, blog.posts[0].title]), [0, "First post"]);
  await f.locator(".publishbar .button").click();
  await page.waitForFunction(() => blog.signed === 1);
  assert.equal(await page.evaluate(() => blog.posts[0].title), "Saved locally");
  await page.evaluate(() => {
    blog.posts[0].title = "Later signed edit";
    blog.send("setSiteInfo", {event:["file_done","data/data.json"]});
  });
  await title.filter({hasText:"Later signed edit"}).waitFor();
});
