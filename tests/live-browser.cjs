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
function mount({thread, xid}) {
  const frame = document.createElement("iframe");
  const site = {address:"epix1blog", settings:{own:!thread && !xid}, content:{modified:0}};
  const posts = [{post_id:1, title:"First post", body:"Hello", date_published:1759201207, votes:0, comments:0}];
  const comments = [];
  const send = (cmd, params) => frame.contentWindow.postMessage({cmd, params}, location.origin);
  const draft = {title:"Blog", post:structuredClone(posts), next_post_id:2};
  window.blog = {posts, comments, send, draft, title:draft.title, starts:0, reads:0, signed:0};
  const records = [];
  if (xid) {
    Object.assign(site, {auth_address:"device1", xid_directory:"alice.epix", cert_user_id:"alice@xid.epix"});
    const {post_id, title, date_published} = posts[0];
    const body = "Hello\n\n* * *\n\nMore **text**";
    Object.assign(posts[0], {posting_xid:site.xid_directory, live_xid:1, body});
    records.push({post_id, title, body, date_published, author:site.auth_address, sign:"original", clock:100,
      supersedes:0, nonce:"a".repeat(32), date_added:date_published, deleted:false});
    if (!thread) posts.push({...posts[0], post_id:2, live_xid:0, title:"Archived"});
    blog.confirmations = 0;
  }
  function query(sql, args) {
    blog.reads++;
    if (sql.startsWith("SELECT key, value")) return [{key:"title", value:blog.title}, {key:"posting_xid", value:site.xid_directory}];
    if (sql.startsWith("SELECT post.* FROM")) return posts.filter(p => p.post_id === args.post_id);
    if (sql.startsWith("SELECT post.*, COUNT(")) return posts.slice(0,16);
    if (sql.startsWith("SELECT *,")) return posts;
    if (sql.startsWith("SELECT comment.*, post.title")) return comments.slice(0,3);
    if (sql.startsWith("SELECT comment.*,")) return comments;
    return [];
  }
  function authorCommand(cmd, params, fallback) {
    const path = "data/users/alice.epix/posts.json";
    if (cmd === "xidResolve") return {name:"alice", tld:"epix"};
    if (cmd === "fileRules") return {merge_files:{"posts.json":{class:"epix-orset-1"}}};
    if (cmd === "fileGet" && params.inner_path === path) return JSON.stringify({record_format:"epix-orset-1", post:records});
    if (cmd === "wrapperConfirm") {
      blog.confirmations++;
      return blog.confirmations > 1;
    }
    if (cmd === "recordSign" && params[1] === path) {
      return {...params[0], author:site.auth_address, sign:"version" + records.length, ctx:site.address + "/" + path};
    }
    if (cmd === "fileWrite" && params[0] === path) records.push(...JSON.parse(atob(params[1])).post);
    if (cmd === "sitePublish" && params.inner_path === "data/users/alice.epix/content.json") {
      const version = records.at(-1);
      if (version.deleted) posts.shift();
      else Object.assign(posts[0], {title:version.title, body:version.body});
      blog.signed++;
      return "ok";
    }
    return fallback;
  }
  addEventListener("message", ({source, origin, data:{cmd,id,params}}) => {
    if (source !== frame.contentWindow || origin !== location.origin) return;
    if (cmd === "innerReady") {
      blog.starts++;
      send("wrapperOpenedWebsocket");
      // Peer announcements can arrive before the first siteInfo response.
      return send("setSiteInfo", {address:site.address, event:["file_done", "data/data.json"]});
    }
    let result = cmd === "dbQuery" ? query(...params) :
      ({siteInfo:site, serverInfo:{language:"en"}, fileGet:'{}', fileList:[], fileWrite:"ok", wrapperPrompt:"test"}[cmd] || {});
    if (cmd === "fileGet" && params[0] === "data/data.json") result = JSON.stringify(draft);
    if (cmd === "fileWrite" && params[0] === "data/data.json") {
      Object.assign(draft, JSON.parse(decodeURIComponent(escape(atob(params[1])))));
    }
    if (xid) result = authorCommand(cmd, params, result);
    else if (cmd === "sitePublish" || cmd === "siteSign") {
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

async function open(t, thread, xid = false) {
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
  await page.evaluate(mount, {thread, xid});
  const f = page.frameLocator("iframe");
  await f.locator("body.loaded").waitFor();
  return {page, f};
}

for (const thread of [false, true]) {
  test(`xID author edits and confirms deletion on the ${thread ? "mobile permalink" : "post list"}`, async t => {
    const {page, f} = await open(t, thread, true);
    const post = f.locator(thread ? ".post-full" : "#post_1");
    if (!thread) {
      await f.locator("#post_2 .posting-xid").waitFor();
      assert.equal(await f.locator("#post_2").getByRole("button", {name:/Edit|Delete/}).count(), 0);
    }
    await post.getByRole("button", {name:"Edit", exact:true}).click();
    const form = f.locator(".xid-composer");
    await form.waitFor();
    assert.equal(await form.locator("textarea").inputValue(), "Hello\n\n* * *\n\nMore **text**");
    await form.locator("input").fill("Updated title");
    await form.locator("textarea").fill("Updated **body**");
    await form.locator(".submit-post").click();
    await post.locator(".title").filter({hasText:"Updated title"}).waitFor();
    assert.equal(await post.locator(".body strong").innerText(), "body");

    const remove = post.getByRole("button", {name:"Delete", exact:true});
    await remove.waitFor();
    await page.evaluate(() => blog.send("setSiteInfo", {cert_user_id:"reader@xid.epix", xid_directory:"reader.epix"}));
    await remove.waitFor({state:"hidden"});
    assert.equal(await post.getByRole("button", {name:"Edit", exact:true}).count(), 0);
    await page.evaluate(() => blog.send("setSiteInfo", {cert_user_id:"alice@xid.epix", xid_directory:"alice.epix"}));
    await remove.click();
    await page.waitForFunction(() => blog.confirmations === 1);
    assert.equal(await page.evaluate(() => blog.signed), 1);
    await remove.click();
    if (thread) await f.locator(".notfound").waitFor();
    else await post.waitFor({state:"detached"});
    assert.deepEqual(await page.evaluate(() => [blog.confirmations, blog.signed]), [2, 2]);
  });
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
