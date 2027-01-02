"use strict";

const assert = require("node:assert/strict");
const {test} = require("node:test");

const address = "epix1x8g58j92atv2qt8g3akakh6vufu95ps2v9vvfs";
const path = address + "/?file=" + "a".repeat(32);
const local = "http://localhost:43110/" + path;
const portable = "epix://" + path;

const {EpixFrame} = require("../js/lib/epixframe.js");
globalThis.window = {location: {pathname: "/"}, EpixFrame, EpixFiles: require("../js/lib/epix-files.js")};
require("../js/lib/epix-avatar.js");
require("../js/utils/SharedFiles.js");
let paste, attachmentFields;
window.SharedFiles.installAttachments = (_, selector) => { attachmentFields = selector; };
globalThis.document = {addEventListener(name, listener) { if (name === "paste") paste = listener; }};
window.EpixFrame = class { log() {} };
globalThis.LogMixin = {};
globalThis.marked = require("../js/lib/marked.min.js");
require("../js/utils/Text.js");
require("../js/utils/Meditor.js");
require("../js/EpixBlog.js");
const {Text, Meditor, Page} = window;
globalThis.Text = Text;

test("delegated paste replaces the selected text in comments and xID posts", () => {
  for (const selector of [".comment-textarea", ".comment textarea.editor", ".xid-composer textarea[name=body]"]) {
    assert.ok(attachmentFields.split(", ").includes(selector));
    const input = {
      value: "before old after", selectionStart: 7, selectionEnd: 10, ownerDocument: document,
      closest(selectors) { if (selectors.split(", ").includes(selector)) return this; },
      setRangeText(value, start, end) { this.value = this.value.slice(0, start) + value + this.value.slice(end); },
      dispatchEvent(event) { assert.equal(event.type, "input"); }
    };
    let prevented = false;
    paste({clipboardData: {getData: () => local}, target: input, preventDefault() { prevented = true; }});
    assert.equal(input.value, "before " + portable + " after");
    assert.equal(prevented, true);
  }
});

test("owner and comment Markdown defer Lockr images to the viewer", () => {
  for (const sanitize of [true, false]) {
    const html = Text.renderMarked("![Document](" + local + ")", {sanitize});
    assert.equal(html.trim(), '<p><a href="' + portable + '">Document</a></p>');
  }
  const external = "![Example](https://example.org/example.png)";
  assert.match(Text.renderMarked(external), /<img src=/);
  assert.doesNotMatch(Text.renderMarked(external, {sanitize: true}), /<img/);
});

test("delegate links are inert until validated after sanitizing", () => {
  const html = Text.renderMarked("[Document](" + local + ")", {byXid: true});
  assert.equal(html.trim(), '<p><a href="#' + portable + '">Document</a></p>');
  function anchor(href) {
    return {href, getAttribute() { return this.href; }, setAttribute(_, value) { this.href = value; }};
  }
  const links = [anchor("#" + portable), anchor("#epix://untrusted")];
  const body = {querySelectorAll: () => links};
  let mounted;
  window.SharedFiles.mount = value => { mounted = value; };
  Text.mountLockr(body);
  assert.equal(mounted, body);
  assert.deepEqual(links.map(link => link.href), [portable, "#epix://untrusted"]);
});

test("delegated password links survive sanitizing without becoming image requests", () => {
  const link = portable + "&share=v1." + Buffer.alloc(88, 251).toString("base64url");
  const fragment = "#" + link.replace("&", "&amp;");
  for (const body of ["[Open](" + link + ")", "![](" + link + ")", "<" + link + ">"]) {
    const html = Text.renderMarked(body, {byXid: true});
    assert.ok(html.includes('<a href="' + fragment + '">'));
    assert.doesNotMatch(html, /<img/);
  }
  assert.doesNotMatch(Text.renderMarked("[Broken](" + link.slice(0, -1) + ")", {byXid: true}), /href="#epix:/);
});

test("CodeMirror converts only the pasted region while respecting Markdown fences", () => {
  function paste(before, after) {
    const editor = {getValue: () => before + "abc" + after, indexFromPos: pos => pos};
    let pasted = local;
    Meditor.prototype.portablePaste(editor, {
      origin: "paste", text: [local], from: before.length, to: before.length + 3,
      update(from, to, lines) { pasted = lines.join("\n"); }
    });
    return pasted;
  }
  assert.equal(paste(local + "\n[Link](", ") rest"), portable);
  assert.equal(paste("~~~\n", "\n~~~"), local);
});

function field(name) {
  const data = {editable: name, "editable-mode": name === "title" ? "simple" : "meditor"};
  return {
    data(key, value) {
      if (value !== undefined) data[key] = value;
      return data[key];
    }
  };
}

test("owner post edits normalize only the body and leave code untouched", () => {
  const page = new Page.constructor();
  page.cmd = (command, params, cb) => cb(JSON.stringify({post: [{post_id: 42}]}));
  let saved;
  page.writeData = (data, cb) => { saved = data.post[0]; cb(true); };
  const code = "\n~~~\n" + local + "\n~~~";
  const changes = [{elem: field("body"), content: local + code}, {elem: field("title"), content: local}];
  page.saveObjectFields({data: () => "Post:42"}, changes, () => {});
  assert.equal(saved.body, portable + code);
  assert.equal(changes[0].elem.data("content"), saved.body);
  assert.equal(saved.title, local);
  assert.equal(page.portableContent("Site", field("body"), local), local);
});

test("comment edits update both the signed record and the editable source", () => {
  const page = new Page.constructor();
  page.getObject = () => ({data: () => "Comment:42", css() {}});
  let edit;
  page.editRecord = (file, id, changes) => { edit = {file, id, changes}; };
  const body = field("body");
  page.saveContent(body, local);
  assert.deepEqual(edit, {file: "comments.json", id: 42, changes: {body: portable}});
  assert.equal(body.data("content"), portable);
});
