const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

function setup() {
  const calls = [], timers = [], posts = [];
  const element = new Proxy({ length: 0, hasClass: () => false }, {
    get: (target, key) => key in target ? target[key] : () => element,
  });
  const $ = () => element;
  $.when = () => ({ done() {} });
  let now = 0;
  const context = vm.createContext({
    $, Date: {now: () => now}, clearTimeout() {},
    setTimeout(cb, ms) {
      if (ms < 60000) return timers.push(() => { now += ms; cb(); });
    },
    document: { location: {href: ""}, getElementById: () => null },
    User: { checkCert() {} },
    translateDOM() {}, loadLanguage(lang, cb) { cb(); },
  });
  // Exercise the bundled subscription logic with a controllable clock.
  vm.runInContext(fs.readFileSync(path.join(__dirname, "../js/lib/epixframe.js"), "utf8"), context);
  const frame = new context.EpixFrameModule.EpixFrame();
  context.window = {location: {search: ""}, EpixFrame: class {
    log() {}
    watchDbQuery(...args) { return frame.watchDbQuery(...args); }
  }};
  vm.runInContext(fs.readFileSync(path.join(__dirname, "../js/EpixBlog.js"), "utf8"), context);
  const page = context.window.Page;
  context.Page = page;
  frame.cmd = (...args) => page.cmd(...args);
  Object.assign(page, {
    data: null, page: 1, site_info: null, event_site_info: { resolve() {} },
    cmd(command, params, cb) { calls.push({ command, params, cb }); },
    applyPagerdata() {}, applyPostdata(elem, post) { posts.push(post); },
    pageLoaded() { this.loaded = true; }, checkPublishbar() {}, migrateRecords() {},
    startLoadingTimeout() {}, routeUrl() { this.routed = true; },
  });
  const take = (command) => {
    const index = calls.findIndex(call => call.command === command);
    assert.notEqual(index, -1, `expected ${command}`);
    return calls.splice(index, 1)[0];
  };
  const notify = event => frame._onMessage({data: {cmd: "setSiteInfo", params: {event}}});
  return { page, timers, posts, take, notify, calls, frame };
}

test("the post list retries an unavailable database instead of throwing", () => {
  const { page, timers, posts, take } = setup();
  page.pageMain();
  take("dbQuery").cb({ error: "database is rebuilding" });
  timers.shift()();
  assert.doesNotThrow(() => take("dbQuery").cb({ error: "database is rebuilding" }));
  assert.equal(posts.length, 0);
  assert.equal(page.loaded, undefined);
  assert.equal(timers.length, 1);
  timers.shift()();
  take("dbQuery").cb([{ post_id: 1, title: "Recovered post" }]);
  assert.equal(posts.length, 1);
  assert.equal(page.loaded, true);
});

test("a failed metadata query preserves data and retries", () => {
  const { page, timers, take } = setup();
  page.data = { title: "Existing title" };
  page.loadData();
  take("dbQuery").cb({ error: "database is rebuilding" });
  assert.equal(page.data.title, "Existing title");
  assert.equal(timers.length, 1);
  timers.shift()();
  take("dbQuery").cb([{ key: "title", value: "Recovered title" }]);
  assert.equal(page.data.title, "Recovered title");
});

test("initial rendering waits for blog metadata", () => {
  const { page, take } = setup();
  page.onOpenWebsocket();
  take("serverInfo").cb({ language: "en" });
  take("siteInfo").cb({ address: "epix1blog", settings: { own: false } });
  assert.equal(page.routed, undefined);
  take("dbQuery").cb([]);
  assert.equal(page.routed, true);
});

test("progress events preserve identity and ownership settings", () => {
  const { page } = setup();
  page.setSiteinfo({ auth_address: "epix1me", cert_user_id: "me@xid.epix",
    settings: { own: true, size: 10 }, content: { title: "Blog" } });
  page.setSiteinfo({ peers: 3, settings: { size: 20 } });
  assert.equal(page.site_info.auth_address, "epix1me");
  assert.equal(page.site_info.settings.own, true);
  assert.equal(page.site_info.settings.size, 20);
  page.setSiteinfo({ auth_address: null, cert_user_id: null, settings: { own: false } });
  assert.equal(page.site_info.auth_address, null);
  assert.equal(page.site_info.settings.own, false);
});


test("database retries are bounded and keep the loading state visible", () => {
  const { page, timers, take } = setup();
  page.initial_load = true;
  let warning;
  page.setLoadingProgress = (progress, message) => { warning = message; };
  page.loadData("new", () => { throw Error("must not render an error as rows"); });
  for (let attempt = 0; attempt <= 20; attempt++) {
    take("dbQuery").cb({ error: "database unavailable" });
    if (attempt < 20) timers.shift()();
  }
  assert.equal(timers.length, 0);
  assert.match(warning, /Retry loading/);
  assert.equal(page.initial_load, true);
});

test("comment bursts refresh the post list once and skip unchanged rows", () => {
  const {page, timers, calls, posts, notify, take} = setup();
  page.loadData("new");
  take("dbQuery").cb([{key:"title", value:"First"}]);
  page.pageMain();
  take("dbQuery").cb([{post_id:1}]);
  notify(["file_done", "img/avatar.svg"]);
  notify(["file_done", "languages/en.json"]);
  assert.equal(timers.length, 0);
  for (let i = 0; i < 10; i++) notify(["file_done", "data/users/reader.epix/comments.json"]);
  assert.equal(timers.length, 1);
  timers.shift()();
  const query = take("dbQuery");
  assert.match(query.params[0], /COUNT\(comment.post_id\)/);
  query.cb([{post_id:1}]);
  assert.equal(calls.length, 0);
  assert.equal(posts.length, 1);
});

test("metadata and posts catch up on edits, deletes and site completion", () => {
  const {page, timers, posts, notify, take} = setup();
  let routes = 0;
  page.loadData("new", () => routes++);
  take("dbQuery").cb([{key:"title", value:"First"}]);
  page.pageMain();
  take("dbQuery").cb([{post_id:1}]);
  for (const event of [["file_done","data/data.json"], ["file_deleted","data/users/content.json"], ["site_done"]]) {
    notify(event);
    while (timers.length) timers.shift()();
    take("dbQuery").cb([{key:"title", value:event[0]}]);
    take("dbQuery").cb([{post_id:2}]);
    assert.equal(page.data.title, event[0]);
  }
  assert.deepEqual(posts.map(post => post.post_id), [1,2]);
  assert.equal(routes, 1);
});

test("a replaced page or detached socket cannot deliver a delayed response", () => {
  const {page, frame, posts, take, calls} = setup();
  page.pageMain();
  const previous = take("dbQuery");
  page.page = 2;
  page.pageMain();
  const second = take("dbQuery");
  assert.match(second.params[0], /LIMIT 15, 16/);
  previous.cb([{post_id:1}]);
  frame.onOpenWebsocket = () => page.onOpenWebsocket();
  frame._onMessage({data:{cmd:"wrapperClosedWebsocket"}});
  frame._onMessage({data:{cmd:"wrapperOpenedWebsocket"}});
  second.cb([{post_id:2}]);
  take("siteInfo").cb({address:"epix1blog", settings:{own:false}});
  take("dbQuery").cb([{post_id:3}]);
  assert.deepEqual(posts.map(post => post.post_id), [3]);
  assert.equal(calls.length, 0);
});

test("a legacy database without votes still subscribes to posts", () => {
  const {page, timers, posts, take, notify} = setup();
  page.pageMain();
  for (let i = 0; i < 3; i++) {
    take("dbQuery").cb({error:"no such table: post_vote"});
    if (timers.length) timers.shift()();
  }
  const fallback = take("dbQuery");
  assert.match(fallback.params[0], /-1 AS votes/);
  fallback.cb([{post_id:1}]);
  notify(["updated", true]);
  timers.shift()();
  take("dbQuery").cb([{post_id:2}]);
  assert.deepEqual(posts.map(post => post.post_id), [1, 2]);
});

test("an identity change rebinds the active reader and retires the previous snapshot", () => {
  const {page, posts, take} = setup();
  page.setSiteinfo({auth_address:"a", xid_directory:"alice.epix", settings:{own:false}});
  page.pageMain();
  const previous = take("dbQuery");
  assert.equal(previous.params[1].viewer, "users/alice.epix");
  page.setSiteinfo({auth_address:"b", xid_directory:"bob.epix"});
  const current = take("dbQuery");
  assert.equal(current.params[1].viewer, "users/bob.epix");
  previous.cb([{post_id:1, voted:1}]);
  current.cb([{post_id:1, voted:0}]);
  assert.deepEqual(posts.map(post => post.voted), [0]);
});

test("an initial database outage does not permanently disable voting", () => {
  const {page, timers, take} = setup();
  page.pageMain();
  for (let i = 0; i < 3; i++) {
    take("dbQuery").cb({error:"database busy"});
    if (timers.length) timers.shift()();
  }
  const retry = take("dbQuery");
  assert.match(retry.params[0], /FROM post_vote/);
  retry.cb([{post_id:1}]);
  assert.equal(page.loaded, true);
});

test("a stale startup reply cannot overwrite identity or route a second time", () => {
  const {page, calls, take} = setup();
  page.onOpenWebsocket();
  take("serverInfo").cb({language:"en"});
  const stale = take("siteInfo");
  page.onCloseWebsocket();
  stale.cb({address:"epix1blog", auth_address:"old"});
  assert.equal(page.site_info, null);
  assert.equal(calls.length, 0);
  page.onOpenWebsocket();
  take("serverInfo").cb({language:"en"});
  take("siteInfo").cb({address:"epix1blog", auth_address:"new"});
  take("dbQuery").cb([]);
  assert.equal(page.site_info.auth_address, "new");
  assert.equal(page.routed, true);
});

test("a sparse file event cannot start the page before siteInfo or lose owner settings", () => {
  const {page, take} = setup();
  delete page.checkPublishbar;
  const params = {address:"epix1blog", event:["file_done", "data/data.json"]};
  page.onOpenWebsocket();
  take("serverInfo").cb({language:"en"});
  page.actionSetSiteInfo({params});
  assert.equal(page.site_info, null);
  take("siteInfo").cb({address:params.address, settings:{own:true}});
  take("dbQuery").cb([{key:"modified", value:3}]);
  page.actionSetSiteInfo({params});
  assert.equal(page.site_info.settings.own, true);
  assert.equal(page.routed, true);
});
