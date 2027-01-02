(function () {
  "use strict";

  const rulesPath = "data/users/content.json";
  const collection = "posts.json";
  const syncTimeoutMs = 120000;
  const changedPost = "This post changed or is no longer available. Sync the blog and reopen the post.";

  // The database gives us the visible text. The signed history also has the
  // creator, nonce and clocks needed to supersede it without changing its ID.
  function postVersion(post, records) {
    const versions = records.filter(r => r?.post_id === post.post_id);
    versions.sort((a, b) => a.clock - b.clock || (a.sign > b.sign ? 1 : -1));
    const latest = versions.at(-1);
    if (!latest || latest.title !== post.title || latest.body !== post.body ||
        latest.date_published !== post.date_published) throw new Error(changedPost);
    const original = versions.find(r => r.xid_edit_of === undefined &&
      (latest.xid_edit_of === undefined || r.sign === latest.xid_edit_of));
    if (!original?.sign || !original.author || !original.nonce || !Number.isSafeInteger(original.date_added) ||
        versions.some(r => r.deleted || !Number.isSafeInteger(r.clock) || r.clock >= Number.MAX_SAFE_INTEGER ||
          r.nonce !== original.nonce || r.date_added !== original.date_added ||
          r.date_published !== original.date_published || (r.xid_edit_of === undefined && r.author !== original.author))) {
      throw new Error("Could not verify the original post. Sync the blog and try again.");
    }
    return {original, clock: latest.clock};
  }

  // EpixNet authenticates each device against the chain for this directory.
  // Only this include is owner-signed. A name in a post or a reader's
  // content.json is never a grant.
  function validName(name) {
    return typeof name === "string" && /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?\.epix$/.test(name);
  }

  // EDX transfers manifests up to 8 MiB. Bound the node's one-space,
  // ASCII-escaped JSON and leave room for signing metadata.
  function checkManifestSize(manifest) {
    const json = JSON.stringify(manifest, null, 1);
    let bytes = json.length;
    for (let i = 0; i < json.length; i++) {
      if (json.charCodeAt(i) >= 127) bytes += 5;
    }
    if (bytes > 8 * 1024 * 1024 - 4096) {
      throw new Error("The posting history is too large to publish in the blog rules. Access has not changed.");
    }
  }

  function setGrant(manifest, name) {
    const users = manifest?.user_contents;
    const signers = users?.cert_signers?.["xid.epix"];
    if (!Array.isArray(signers) || !signers.includes("chain") || !users.permissions) {
      throw new Error("This blog needs chain-verified xID user rules.");
    }
    const permissions = users.permissions;
    const previous = manifest.posting_xid;
    // A directory-specific rule takes precedence over a certificate rule.
    // Do not let an author grant shadow an existing ban or custom policy.
    if (name && (permissions[name] === false || permissions[name.split(".")[0] + "@xid.epix"] != null ||
        (name !== previous && permissions[name]?.merge_files?.[collection]))) {
      throw new Error("Review existing permissions for this xID before allowing posting.");
    }
    if (previous && validName(previous)) {
      const old = permissions[previous];
      if (old?.merge_files) {
        delete old.merge_files[collection];
        if (!Object.keys(old.merge_files).length) delete old.merge_files;
        if (!Object.keys(old).length) delete permissions[previous];
      }
    }
    delete manifest.posting_xid;
    if (name) {
      const grant = permissions[name] ??= {};
      grant.merge_files ??= {};
      grant.merge_files[collection] = {class: "epix-orset-1", max_size: 3000000};
      manifest.posting_xid = name;
    }
  }

  class BlogAuthors {
    constructor(page) {
      this.page = page;
      this.confirming = false;
      this.controls = document.querySelector(".blog-author-controls");
      this.name = this.controls.querySelector("input");
      this.controls.querySelector(".grant-author").onclick = () => this.configure(this.name.value.trim().toLowerCase());
      this.controls.querySelector(".remove-author").onclick = () => this.configure(null);
      this.open = document.querySelector(".new-xid-post");
      this.form = document.querySelector(".xid-composer");
      this.open.onclick = () => this.compose();
      this.form.onsubmit = event => {
        event.preventDefault();
        return this.submit();
      };
      this.form.querySelector(".cancel-post").onclick = () => this.close();
    }

    isOwner() {
      const info = this.page.site_info;
      return !!(info?.settings?.own || info?.privatekey);
    }

    canPost() {
      const info = this.page.site_info;
      const name = this.page.data?.posting_xid;
      return validName(name) && name === info?.xid_directory && !!info.auth_address &&
        info.cert_user_id === name.split(".")[0] + "@xid.epix";
    }

    setPostActions(element, post) {
      let actions = element.querySelector(".xid-actions");
      if (!post.live_xid) {
        actions?.remove();
        return;
      }
      if (!actions) {
        actions = document.querySelector("#xid-actions").content.firstElementChild.cloneNode(true);
        element.querySelector(".details").append(actions);
      }
      actions.dataset.xid = post.posting_xid;
      actions.querySelector(".edit-post").onclick = () => this.compose(post);
      actions.querySelector(".delete-post").onclick = () => this.removePost(post);
      this.refreshActions(actions);
    }

    refreshActions(actions) {
      actions.hidden = !this.canPost() || actions.dataset.xid !== this.page.data.posting_xid ||
        !this.form.hidden || this.confirming;
    }

    refresh() {
      const name = this.page.data?.posting_xid;
      this.controls.hidden = !this.isOwner() || !this.page.data;
      if (this.shownName !== name) {
        this.name.value = name || "";
        this.shownName = name;
      }
      this.controls.querySelector(".remove-author").hidden = !name;
      const canPost = this.canPost();
      this.open.textContent = canPost ? "Post as " + name : "";
      this.open.hidden = !canPost || !this.form.hidden || this.confirming;
      for (const actions of document.querySelectorAll(".xid-actions")) this.refreshActions(actions);
      if (!this.form.hidden) {
        const matches = this.matchesAuthor();
        const submit = this.form.querySelector(".submit-post");
        if (submit.disabled !== !matches) {
          submit.disabled = !matches;
          this.form.querySelector("output").textContent = matches ? "" : "Reconnect the original posting identity to continue.";
        }
      }
    }

    async confirmGrant(name, previous) {
      let action = "Remove xID posting access?";
      if (name !== null) {
        if (!validName(name)) throw new Error("Enter a full xID such as alice.epix.");
        const profile = await this.page.cmd("xidResolve", [name]);
        if (!profile || profile.name + "." + profile.tld !== name) throw new Error("Could not verify that xID.");
        action = "Allow all linked devices of " + name + " to publish posts?";
      }
      const warning = previous && previous !== name ?
        " EpixBlog will sync first to keep existing posts and comments visible. " + previous + " will then lose access to publish new posts." : "";
      const answer = await this.page.cmd("wrapperConfirm", [action + warning, "Sign and publish"]);
      return answer === 1 || answer === true;
    }

    async syncHistory(address) {
      const page = this.page;
      if (page.site_info.settings?.serving === false) {
        throw new Error("Resume the blog before changing posting access. It cannot sync while paused.");
      }
      const request = page.randNonce();
      let onUpdate, onDisconnect, timer;
      try {
        await new Promise((resolve, reject) => {
          // "Updated" only acknowledges dispatch. A fast node can send the
          // completion event before that reply, so listen first and await both.
          let accepted = false;
          let completed = false;
          const fail = () => reject(new Error("Could not sync the blog. Posting access is unchanged. Try again."));
          onUpdate = (cmd, message) => {
            const info = message?.params;
            if (cmd !== "setSiteInfo" || info?.address !== address ||
                info.update_request_id !== request || info.event?.[0] !== "updated") return;
            // A completed check with no changes has update_applied === false.
            if (info.settings?.serving === false || info.content_updated === false ||
                typeof info.update_applied !== "boolean") return fail();
            completed = true;
            if (accepted) resolve();
          };
          onDisconnect = fail;
          page.on("request", onUpdate);
          page.on("closeWebsocket", onDisconnect);
          timer = setTimeout(fail, syncTimeoutMs);
          page.cmd("siteUpdate", {address, update_request_id: request}).then(reply => {
            if (reply !== "Updated" && reply !== "ok") return fail();
            accepted = true;
            if (completed) resolve();
          }, fail);
        });
      } finally {
        clearTimeout(timer);
        page.off("request", onUpdate);
        page.off("closeWebsocket", onDisconnect);
      }
    }

    checkOwner(expected) {
      const info = this.page.site_info;
      if (!this.isOwner() || info.address !== expected.address || info.auth_address !== expected.owner ||
          (this.page.data?.posting_xid || null) !== expected.previous) {
        throw new Error("Posting access or the connected identity changed. Reload the blog before trying again.");
      }
    }

    async preserveHistory(manifest) {
      const name = manifest.posting_xid;
      if (!validName(name)) throw new Error("Invalid posting xID in the blog rules.");
      const path = {inner_path: "data/users/" + name + "/content.json", required: false};
      const child = await this.page.cmd("fileGet", path);
      const declared = child && JSON.parse(child).files_merged;
      const {posts, comments, liveComments} = await this.page.postingHistory(name, declared);
      if (await this.page.cmd("fileGet", path) !== child) {
        throw new Error("The author's files changed. Try again to sync the latest posts and comments.");
      }
      // Never overwrite a previously signed post, even after reauthorization.
      const saved = manifest.archived_posts || [];
      const ids = new Set(saved.map(post => post.post_id));
      if (posts.length) manifest.archived_posts = saved.concat(posts.filter(post => !ids.has(post.post_id)));
      if (liveComments) {
        const others = (manifest.archived_comments || []).filter(comment => comment.directory !== "users/" + name);
        manifest.archived_comments = others.concat(comments);
      }
    }

    async publishGrant(name, key, expected) {
      const raw = await this.page.cmd("fileGet", [rulesPath]);
      const manifest = JSON.parse(raw);
      if ((manifest?.posting_xid || null) !== expected.previous) {
        throw new Error("Posting access changed. Reload the blog before trying again.");
      }
      if (manifest.posting_xid && manifest.posting_xid !== name) {
        await this.preserveHistory(manifest);
        if (await this.page.cmd("fileGet", [rulesPath]) !== raw) {
          throw new Error("Posting access changed. Reload the blog before trying again.");
        }
      }
      this.checkOwner(expected);
      setGrant(manifest, name);
      checkManifestSize(manifest);
      const draft = Text.jsonEncode(manifest);
      if (await this.page.cmd("fileWrite", [rulesPath, draft]) !== "ok") {
        throw new Error("Could not write the blog rules.");
      }
      try {
        const result = await this.page.cmd("sitePublish", {inner_path: rulesPath, privatekey: key});
        if (result !== "ok") throw new Error("Could not sign and publish the blog rules.");
      } catch (error) {
        // Restore the previous bytes only if the unsigned draft is unchanged.
        // A network timeout can happen after the node successfully signs.
        const current = await this.page.cmd("fileGet", [rulesPath]);
        if (Text.encodeFile(current) === draft) {
          await this.page.cmd("fileWrite", [rulesPath, Text.encodeFile(raw)]);
        }
        throw error;
      }
    }

    async configure(name) {
      if (!this.isOwner() || this.controls.disabled) return;
      if (!this.page.site_info.auth_address) {
        User.triggerCertXid(() => this.configure(name));
        return;
      }
      const status = this.controls.querySelector("output");
      status.textContent = "";
      const expected = {
        address: this.page.site_info.address,
        owner: this.page.site_info.auth_address,
        previous: this.page.data.posting_xid || null
      };
      this.controls.disabled = true;
      try {
        if (!await this.confirmGrant(name, expected.previous)) return;
        this.checkOwner(expected);
        if (expected.previous && expected.previous !== name) {
          status.textContent = "Syncing posts and comments…";
          await this.syncHistory(expected.address);
          this.checkOwner(expected);
          status.textContent = "";
        }
        const key = this.page.site_info.privatekey ? "stored" : await this.page.cmd("wrapperPrompt", ["Enter your private key:", "password"]);
        if (!key) return;
        status.textContent = "Saving posting access…";
        await this.publishGrant(name, key, expected);
        status.textContent = name ? "Posting enabled for " + name : "Posting access removed.";
        this.page.reloadPosts();
      } catch (error) {
        status.textContent = error.message || "Could not update posting access. Try again.";
      } finally {
        this.controls.disabled = false;
      }
    }

    matchesAuthor() {
      return this.canPost() && this.author === this.page.site_info.auth_address &&
        this.xid === this.page.data.posting_xid;
    }

    compose(post = null, deleting = false) {
      if (!this.canPost() || !this.form.hidden || this.confirming ||
          (post && (!post.live_xid || post.posting_xid !== this.page.data.posting_xid))) return;
      this.author = this.page.site_info.auth_address;
      this.xid = this.page.data.posting_xid;
      this.post = post;
      this.deleting = deleting;
      const legend = post ? "Edit post" : "New post";
      this.form.querySelector("legend").textContent = deleting ? "Delete post" : legend;
      this.form.querySelector(".cancel-post").textContent = "Cancel";
      this.form.querySelector(".submit-post").textContent = deleting ? "Delete post" : "Sign and publish";
      const {title, body} = this.form.elements;
      title.readOnly = body.readOnly = deleting;
      if (post) {
        title.value = post.title;
        body.value = post.body;
      }
      this.form.hidden = false;
      this.refresh();
      if (deleting) return this.submit();
      title.focus();
    }

    async removePost(post) {
      if (!this.canPost() || this.confirming || !this.form.hidden) return;
      const author = this.page.site_info.auth_address;
      this.confirming = true;
      this.refresh();
      let answer;
      try {
        answer = await this.page.cmd("wrapperConfirm", ["Delete this xID post and publish the deletion?", "Delete"]);
      } catch {
        this.page.cmd("wrapperNotification", ["error", "Could not confirm the deletion. Please try again."]);
        return;
      } finally {
        this.confirming = false;
        this.refresh();
      }
      if ((answer === 1 || answer === true) && author === this.page.site_info.auth_address) {
        return this.compose(post, true);
      }
    }

    close() {
      window.SharedFiles?.cancelAttachments?.(this.form);
      this.form.reset();
      this.form.querySelector("output").textContent = "";
      this.form.hidden = true;
      this.record = this.post = this.pendingPublish = null;
      this.refresh();
    }

    async checkAccess() {
      const rules = await this.page.cmd("fileRules", [this.page.recordContentPath()]);
      if (rules?.merge_files?.[collection]?.class !== "epix-orset-1" || !this.matchesAuthor()) {
        throw new Error("Posting access has changed. Check the connected xID.");
      }
    }

    async revision(title, body) {
      const post = this.post;
      const [current, raw] = await Promise.all([
        this.page.currentXidPost(post.post_id),
        this.page.cmd("fileGet", {inner_path: this.page.recordPath(collection), required: true})
      ]);
      if (!current?.live_xid || current.posting_xid !== this.xid || current.title !== post.title ||
          current.body !== post.body || current.date_published !== post.date_published) throw new Error(changedPost);
      const history = JSON.parse(raw);
      if (history?.record_format !== "epix-orset-1" || !Array.isArray(history.post)) throw new Error(changedPost);
      const {original, clock} = postVersion(post, history.post);
      const {post_id, nonce, date_added, date_published} = original;
      const record = {post_id, nonce, date_added, date_published, supersedes: clock,
        clock: Math.max(clock + 1, Date.now()), deleted: this.deleting, body: this.deleting ? "" : body};
      if (!this.deleting) record.title = title;
      if (original.author !== this.author) {
        if (this.page.server_info?.xid_record_edits !== true) {
          throw new Error("Update EpixNet to edit from a linked device, or use the original device.");
        }
        record.xid_edit_of = original.sign;
      }
      return record;
    }

    async saveChanges(title, body) {
      // A successful write may already hide a deleted post. Retry publication
      // directly instead of looking up the post or signing another version.
      if (!this.pendingPublish) {
        const record = await this.revision(title, body);
        if (!this.matchesAuthor()) throw new Error("The connected identity changed.");
        this.pendingPublish = await this.page.writeRecord(collection, record);
      }
      await this.pendingPublish();
    }

    async createPost(title, body) {
      // Keep the nonce and date across retries so a timeout cannot duplicate a post.
      if (!this.record) {
        const now = Time.timestamp();
        this.record = {nonce: this.page.randNonce(), date_added: now, date_published: now,
          clock: Date.now(), supersedes: 0, deleted: false, title, body};
      } else if (this.record.title !== title || this.record.body !== body) {
        const previous = this.record.clock;
        Object.assign(this.record, {title, body, supersedes: previous, clock: Math.max(previous + 1, Date.now())});
      }
      const saved = await this.page.saveRecord(collection, this.record);
      if (!saved) throw new Error("Could not publish. Your draft is still open.");
    }

    async submit() {
      if (this.busy || this.form.hidden || !this.matchesAuthor()) return;
      if (window.SharedFiles?.attachmentsPending?.(this.form)) return;
      const fields = this.form.elements;
      const title = fields.title.value.trim();
      const draft = fields.body.value;
      const body = (window.SharedFiles?.portableText(draft) ?? draft).trim();
      const status = this.form.querySelector("output");
      if (!this.deleting && (!title || !body)) {
        status.textContent = "Enter a title and a post.";
        return;
      }
      this.busy = true;
      status.textContent = "Publishing…";
      this.form.querySelector("fieldset").disabled = true;
      try {
        await this.checkAccess();
        if (this.post) await this.saveChanges(title, body);
        else await this.createPost(title, body);
        this.close();
        this.page.reloadPosts();
      } catch (error) {
        if (this.pendingPublish) {
          fields.title.readOnly = fields.body.readOnly = true;
          this.form.querySelector(".submit-post").textContent = "Retry publication";
          this.form.querySelector(".cancel-post").textContent = "Close";
          status.textContent = "Saved locally. Could not publish the change. Try again.";
        } else {
          status.textContent = error.message || "Could not publish. Your draft is still open.";
        }
        status.scrollIntoView({block: "nearest"});
      } finally {
        this.form.querySelector("fieldset").disabled = false;
        this.busy = false;
      }
    }
  }

  window.BlogAuthors = BlogAuthors;
})();
