(function() {
  var EpixFrame = window.EpixFrame;

  // Join against the owner-signed include, never a user-provided author field.
  // Keep data.json IDs authoritative so a colliding record cannot replace a
  // legacy post, claim its comments or change its permalink.
  const postingXid = "SELECT value FROM keyvalue JOIN json USING (json_id) WHERE directory = 'users' AND file_name = 'content.json' AND key = 'posting_xid'";
  const ownerRules = "j.directory = 'users' AND j.file_name = 'content.json'";
  const visiblePosts = "(SELECT post.*, NULL AS posting_xid, 0 AS live_xid FROM post UNION ALL " +
    "SELECT a.*, 0 AS live_xid FROM archived_post AS a JOIN json AS j USING (json_id) WHERE " + ownerRules + " " +
    "AND NOT EXISTS (SELECT 1 FROM post WHERE post.post_id = a.post_id) UNION ALL " +
    "SELECT p.*, substr(j.directory, 7) AS posting_xid, 1 AS live_xid FROM xid_post AS p JOIN json AS j USING (json_id) " +
    "WHERE j.file_name = 'posts.json' AND j.directory = 'users/' || (" + postingXid + ") " +
    "AND p.post_id BETWEEN 1 AND 9007199254740991 AND p.title IS NOT NULL AND p.body IS NOT NULL " +
    "AND NOT EXISTS (SELECT 1 FROM post WHERE post.post_id = p.post_id) " +
    "AND NOT EXISTS (SELECT 1 FROM archived_post WHERE archived_post.post_id = p.post_id)) AS post";

  // Read the active reader's vote in the same snapshot as the count. A
  // second device can change it without changing the total number of votes.
  const voteFields = "(SELECT COUNT(*) FROM post_vote WHERE post_vote.post_id = post.post_id) AS votes, " +
    "post.post_id IN (SELECT post_id FROM post_vote JOIN json USING (json_id) " +
    "WHERE directory = :viewer AND file_name = 'data.json') AS voted";

  // Revoking posts.json can invalidate the author's entire old user manifest.
  // The raw ID index includes tombstones. An edit or deletion supersedes just
  // that reply, even when a new device only has part of the original thread.
  const visibleComments = "(SELECT c.*, j.directory, k.value AS cert_user_id, 0 AS archived FROM comment AS c " +
    "JOIN json AS j USING (json_id) " +
    "LEFT JOIN json AS info ON info.directory = j.directory AND info.file_name = 'content.json' " +
    "LEFT JOIN keyvalue AS k ON k.json_id = info.json_id AND k.key = 'cert_user_id' UNION ALL " +
    "SELECT a.*, 1 AS archived FROM archived_comment AS a JOIN json AS j USING (json_id) WHERE " + ownerRules + " " +
    "AND NOT EXISTS (SELECT 1 FROM comment_record AS r JOIN json AS src USING (json_id) " +
    "WHERE src.directory = a.directory AND r.post_id = a.post_id)) AS comment";

  class EpixBlog extends EpixFrame {
    get visibleComments() {
      return visibleComments;
    }

    async currentXidPost(post_id) {
      const rows = await this.cmd("dbQuery", ["SELECT post.* FROM " + visiblePosts +
        " WHERE post_id = :post_id AND live_xid = 1", {post_id}]);
      return rows?.[0];
    }

    async postingHistory(name, declared) {
      const [grant, posts, comments] = await Promise.all([
        this.cmd("dbQuery", ["SELECT access.value, files.file_name FROM (" + postingXid + ") AS access " +
          "LEFT JOIN json AS files ON files.directory = 'users/' || access.value"]),
        this.cmd("dbQuery", ["SELECT post_id, title, body, date_published, posting_xid FROM " +
          visiblePosts + " WHERE posting_xid = (" + postingXid + ")"]),
        this.cmd("dbQuery", ["SELECT post_id, blog_post_id, body, date_added, directory, cert_user_id FROM " +
          visibleComments + " WHERE directory = 'users/' || (" + postingXid + ")"])
      ]);
      const indexed = new Set(Array.isArray(grant) ? grant.map(row => row.file_name) : []);
      const pending = ["posts.json", "comments.json"].some(file => declared?.[file] && !indexed.has(file));
      if (pending || grant?.[0]?.value !== name || !Array.isArray(posts) || !Array.isArray(comments) ||
          posts.some(post => post.posting_xid !== name) || comments.some(comment => comment.directory !== "users/" + name)) {
        throw new Error("Could not verify the posting history. Try again to sync the latest posts and comments.");
      }
      return {posts, comments, liveComments: indexed.has("comments.json")};
    }

    init() {
      this.data = null;
      this.site_info = null;
      this.server_info = null;
      this.page = 1;
      this.initial_load = true;
      this.authors = new BlogAuthors(this);
      if (window.BlogLogo && document.querySelector(".blog-logo-controls") && document.querySelector(".avatar-link img.avatar")) {
        this.blogLogo = new BlogLogo(this);
      }
      if (window.BlogFavicon && document.querySelector(".blog-favicon-controls")) {
        this.blogFavicon = new BlogFavicon(this, document.querySelector(".blog-favicon-controls"));
      }

      this.event_page_load = $.Deferred();
      this.event_site_info = $.Deferred();

      this.publish = this.publish.bind(this);
      this.getObject = this.getObject.bind(this);
      this.getContent = this.getContent.bind(this);
      this.saveContent = this.saveContent.bind(this);
      this.submitPostVote = this.submitPostVote.bind(this);
      this.pageLoaded = this.pageLoaded.bind(this);
      this.actionSetSiteInfo = this.actionSetSiteInfo.bind(this);
      this.setSiteinfo = this.setSiteinfo.bind(this);

      var self = this;
      $(".publishbar").off("click").on("click", this.publish);

      // Editable items on own site
      $.when(this.event_page_load, this.event_site_info).done(function() {
        if (self.canEditBlog()) {
          self.addInlineEditors();
          self.checkPublishbar();
          $(".posts .button.new").css("display", "inline-block");
          $(".editbar .icon-help").off("click").on("click", function() {
            $(".editbar .markdown-help").css("display", "block");
            $(".editbar .markdown-help").toggleClassLater("visible", 10);
            $(".editbar .icon-help").toggleClass("active");
            return false;
          });
        }
      });

      $.when(this.event_site_info).done(function() {
        self.log("event site info");
        self.initFollowButton();
      });

      $(".left-more-link").on("click", function() {
        $(".left .left-more").slideToggle();
        $(".left").toggleClass("show-more");
        return false;
      });

      this.bindNewPost();
      this.log("inited!");
    }

    initFollowButton() {
      this.follow = new Follow($(".feed-follow"));
      this.follow.addFeed("Posts", "SELECT post_id AS event_uri, 'post' AS type, date_published AS date_added, title AS title, body AS body, '?Post:' || post_id AS url FROM " + visiblePosts, true);

      const commentFeed = " AS type, date_added, post.title AS title, comment.cert_user_id || ': ' || comment.body AS body, " +
        "'?Post:' || comment.blog_post_id AS url FROM " + visibleComments + " JOIN " + visiblePosts + " ON comment.blog_post_id = post.post_id";
      if (Page.site_info.cert_user_id) {
        var user_dir = Page.site_info.xid_directory || Page.site_info.auth_address;
        var username = User.xid_name || user_dir;
        this.follow.addFeed("Username mentions", "SELECT 'mention'" + commentFeed +
          " WHERE comment.body LIKE '%[" + username + "%' OR comment.body LIKE '%@" + username + "%'", true);
      }

      this.follow.addFeed("Comments", "SELECT 'comment'" + commentFeed);
      this.follow.init();
    }

    // Keep a single subscription for each visible section. Replacing a view
    // also invalidates any old replies still in flight.
    watchRows(name, query, render, checkLegacy = true) {
      this.watches ??= {};
      this.watches[name]?.unsubscribe();
      const withVotes = query.includes(voteFields);
      const tryLegacy = checkLegacy && withVotes;
      const reader = this.site_info?.xid_directory || this.site_info?.auth_address;
      const params = withVotes ? {viewer: reader ? "users/" + reader : null} : null;
      let loaded = false;
      this.watches[name] = this.watchDbQuery(query, params, rows => {
        loaded = true;
        render(rows);
      }, {
        matches: ({event: [kind, path]}) => {
          if (kind !== "file_done" && kind !== "file_deleted") return true;
          if (typeof path !== "string" || path === "dbschema.json") return true;
          if (path === "data/data.json" || path === "data/users/content.json") return true;
          if (name === "metadata") return false;
          if (path.endsWith("/post_votes.json")) return name === "posts";
          if (path.endsWith("/comment_votes.json")) return name === "comments";
          return path.startsWith("data/");
        },
        retries: tryLegacy ? 2 : 20,
        retryDelay: () => 1500,
        onError: error => {
          // Older databases can lack the vote table. Never substitute an
          // empty result for a failed query or discard a populated view.
          if (tryLegacy && !loaded && error?.error) {
            const missing = /no such (table|column).*post_vote/i.test(error.error);
            const retry = missing ? query.replace(voteFields, "-1 AS votes, 0 AS voted") : query;
            this.watchRows(name, retry, render, false);
            return;
          }
          this.log("Blog query unavailable:", name, error);
          if (this.initial_load) this.setLoadingProgress(45, "The blog database is still unavailable. Retry loading.");
        }
      });
    }

    loadData(query, cb) {
      var self = this;
      if (!query) query = "new";
      if (query === "old") {
        query = "SELECT key, value FROM json LEFT JOIN keyvalue USING (json_id) WHERE path = 'data.json'";
      } else {
        query = "SELECT key, value FROM json LEFT JOIN keyvalue USING (json_id) WHERE directory = '' AND file_name = 'data.json' " +
          "UNION ALL SELECT 'posting_xid', (" + postingXid + ")";
      }
      this.watchRows("metadata", query, function(res) {
        self.data = {};
        if (res) {
          for (var i = 0; i < res.length; i++) {
            self.data[res[i].key] = res[i].value;
          }
          if (self.ownerDraft) Object.assign(self.data, self.ownerDraft.profile);
          if (!$(".left").hasClass("editing-object")) {
            $(".left [data-editable='title']").html(self.data.title || "").data("content", self.data.title || "");
            $(".left [data-editable='description']").html(self.data.description ? Text.renderMarked(self.data.description, {profile: true}) : "").data("content", self.data.description || "");
            $(".left [data-editable='links']").html(self.data.links ? Text.renderMarked(self.data.links, {profile: true}) : "").data("content", self.data.links || "");
          }
        }
        // Re-evaluate against the data that just loaded, so a bar shown
        // from a stale mid-update read converges instead of sticking.
        self.blogLogo?.refresh();
        self.authors?.refresh();
        self.checkPublishbar();
        if (cb) {
          cb();
          cb = null;
        }
      });
    }

    loadLastcomments(type, cb) {
      if (!type) type = "show";
      if (!cb) cb = false;
      var self = this;
      var query = "SELECT comment.*, post.title AS post_title FROM " + visibleComments + " " +
        "JOIN " + visiblePosts + " ON (comment.blog_post_id = post.post_id) " +
        "WHERE post.title IS NOT NULL " +
        "ORDER BY date_added DESC LIMIT 3";

      this.watchRows("latest", query, function(res) {
        $(".lastcomments .lastcomment:not(.template)").remove();
        $(".lastcomments").toggle(res.length > 0);
        res.reverse();
        for (var i = 0; i < res.length; i++) {
          var lastcomment = res[i];
          var elem = $(".lastcomment.template").clone().removeClass("template");
          if (type !== "noanim") elem.cssSlideDown();
          elem.prependTo(".lastcomments ul");
          self.applyLastcommentdata(elem, lastcomment);
        }
        if (cb) cb();
        cb = null;
        type = "show";
      });
    }

    applyLastcommentdata(elem, lastcomment) {
      var user_address = lastcomment.directory.replace("users/", "");
      var resolve_address = user_address;
      // site_info only tells us whether this comment is our own, which is a
      // display detail. Without it, still render the comment rather than
      // throwing: the row is already in the page by this point, so throwing
      // leaves whatever the template held standing as if it were a comment.
      var site_info = Page.site_info || {};
      if (user_address === site_info.xid_directory) {
        resolve_address = site_info.auth_address;
      }
      elem.data("xid-author", resolve_address || "");
      User.resolveXidName(resolve_address, function(name, tld, avatar) {
        if (elem.data("xid-author") !== (resolve_address || "")) return;
        User.showCommentAvatar(elem.find(".user_name"), name && avatar, 16);
        if (name) {
          var display = name + "." + tld;
          elem.find(".user_name").text(display + ":").css("color", Text.toColor(display));
        } else {
          elem.find(".user_name").text(Text.formatUsername(user_address) + ":").css("color", Text.toColor(user_address));
        }
      });

      var body = Text.renderMarked(lastcomment.body);
      body = body.replace(/[\r\n]/g, " ");
      body = body.replace(/<blockquote>.*?<\/blockquote>/g, " ");
      body = body.replace(/<.*?>/g, " ");
      if (body.length > 60) {
        body = body.substring(0, 61).replace(/(.*) .*?$/, "$1") + " ...";
      }
      elem.find(".body").html(body);

      var title_hash = lastcomment.post_title.replace(/[#?& ]/g, "+").replace(/[+]+/g, "+");
      var comment_address = lastcomment.post_id + "_" + lastcomment.directory.replace('users/', '');
      elem.find(".postlink").text(lastcomment.post_title).attr("href", "?Post:" + lastcomment.blog_post_id + ":" + title_hash);
      elem.find(".postlink").off("click").on("click", function() {
        // Storage throws inside the node's opaque-origin sandbox; the jump is a nicety.
        try { sessionStorage.setItem("scroll_to_comment", "comment_" + comment_address); } catch (e) {}
      });
    }

    applyPagerdata(page, limit, has_next) {
      var pager = $(".pager");
      if (page > 1) {
        pager.find(".prev").css("display", "inline-block").attr("href", "?page=" + (page - 1));
      }
      pager.find(".next").css("display", has_next ? "inline-block" : "none").attr("href", "?page=" + (page + 1));
    }

    routeUrl(url) {
      window.SharedFiles?.cancelAttachments?.(document);
      this.log("Routing url:", url);
      var match;
      if (match = url.match(/Post:([0-9]+)/)) {
        $("body").addClass("page-post");
        this.post_id = parseInt(match[1]);
        var comment_match = url.match(/:(comment_[^\s:]+)\s*$/);
        this.scroll_to_comment = comment_match ? comment_match[1] : null;
        if (!this.scroll_to_comment) {
          // Storage throws inside the node's opaque-origin sandbox; never let it stop routing.
          try {
            var pending = sessionStorage.getItem("scroll_to_comment");
            if (pending) {
              this.scroll_to_comment = pending;
              sessionStorage.removeItem("scroll_to_comment");
            }
          } catch (e) {}
        }
        this.pagePost();
      } else {
        $("body").addClass("page-main");
        if (match = url.match(/page=([0-9]+)/)) {
          this.page = parseInt(match[1]);
        }
        this.pageMain();
      }
    }

    // - Pages -

    pagePost() {
      var self = this;
      const query = "SELECT *, " + voteFields + " FROM " + visiblePosts + " WHERE post_id = " + this.post_id + " LIMIT 1";
      this.watchRows("posts", query, function(res) {
        if ($(".post-full").hasClass("editing-object")) return;
        res = self.withOwnerDrafts(res, self.post_id);
        if (res.length) {
          var post = res[0];
          self.applyPostdata($(".post-full"), post, true);
          $(".post-full").css("display", "block");
          $(".post-full .like").attr("id", "post_like_" + post.post_id).off("click").on("click", self.submitPostVote);
          $(".notfound").css("display", "none");
          if (!self.watches.comments || Comments.post_id !== post.post_id) {
            const target_id = self.scroll_to_comment;
            self.scroll_to_comment = null;
            Comments.pagePost(post.post_id, target_id && function() {
              setTimeout(function() {
                var target = document.getElementById(target_id);
                if (target) {
                  target.scrollIntoView({behavior: "smooth", block: "center"});
                  $(target).addClass("comment-highlight");
                  setTimeout(function() { $(target).removeClass("comment-highlight"); }, 1500);
                }
              }, 300);
            });
          }
        } else {
          self.watches.comments?.unsubscribe();
          delete self.watches.comments;
          $(".notfound").css("display", "block");
          $(".post-full").css("display", "none");
        }
        if (self.initial_load) User.checkCert();
        self.pageLoaded();
      });
    }

    pageMain() {
      var self = this;
      var limit = 15;
      var query = "SELECT post.*, COUNT(comment.post_id) AS comments, " +
        voteFields + " " +
        "FROM " + visiblePosts + " " +
        "LEFT JOIN " + visibleComments + " ON (comment.blog_post_id = post.post_id) " +
        "GROUP BY post.post_id " +
        "ORDER BY date_published DESC " +
        "LIMIT " + ((this.page - 1) * limit) + ", " + (limit + 1);

      this.watchRows("posts", query, function(res) {
        if ($(".posts .post").hasClass("editing-object")) return;
        res = self.withOwnerDrafts(res);
        self.applyPagerdata(self.page, limit, res.length > limit);
        const displayed = new Set();
        // Leave unchanged nodes in place, including any playing media.
        let before = $(".posts .new")[0];
        for (const post of res.slice(0, limit).reverse()) {
          const id = "post_" + post.post_id;
          displayed.add(id);
          let elem = $("#" + id);
          if (!elem.length) {
            elem = $(".post.template").clone().removeClass("template").attr("id", id);
            elem.find(".like").attr("id", "post_like_" + post.post_id).off("click").on("click", self.submitPostVote);
          }
          self.applyPostdata(elem, post);
          if (elem[0]?.nextElementSibling !== before) elem.insertBefore(before);
          before = elem[0];
          if (self.canEditBlog()) self.addInlineEditors(elem);
        }
        $(".posts > .post:not(.template)").each(function() {
          if (!displayed.has(this.id)) $(this).remove();
        });
        self.pageLoaded();
      });
    }

    bindNewPost() {
      const self = this;
      $(".posts .new").off("click").on("click", function(event) {
        event.preventDefault();
        if (!self.canEditBlog()) return;
        self.cmd("fileGet", ["data/data.json"], function(res) {
          var data = JSON.parse(res);
          data.post.unshift({
            post_id: data.next_post_id,
            title: "New blog post",
            date_published: (+(new Date)) / 1000,
            body: "Blog post body"
          });
          data.next_post_id += 1;

          var elem = $(".post.template").clone().removeClass("template");
          elem.attr("id", "post_" + data.post[0].post_id);
          elem.find(".like").attr("id", "post_like_" + data.post[0].post_id).on("click", self.submitPostVote);
          self.applyPostdata(elem, data.post[0]);
          elem.hide();
          elem.prependTo(".posts").slideDown();
          self.addInlineEditors(elem);

          self.writeData(data, null, data.post[0].post_id);
        });
      });
    }

    // - EOF Pages -

    // All page content loaded
    pageLoaded() {
      $("body").addClass("loaded");
      $('pre code').each(function(i, block) {
        hljs.highlightBlock(block);
      });
      if (this.initial_load) {
        this.event_page_load.resolve();
        this.cmd("innerLoaded", true);
        this.initial_load = false;
        this.setLoadingProgress(100, "Ready!");
        this.hideLoading();
      }
    }

    addInlineEditors(parent) {
      this.logStart("Adding inline editors");
      var elems = $("[data-editable]", parent).filter(function() {
        return !$(this).closest(".template, .meditor, .xid-post").length;
      });
      for (var i = 0; i < elems.length; i++) {
        var elem = $(elems[i]);
        if (!elem.data("editor") && !elem.hasClass("editor")) {
          var editor = new InlineEditor(elem, this.getContent, this.saveContent, this.getObject);
          elem.data("editor", editor);
        }
      }
      this.logEnd("Adding inline editors");
    }

    addImageZoom(parent) {
      var self = this;
      $("img", parent).each(function(i, img_elem) {
        img_elem.onload = function() {
          var $img = $(img_elem);
          var alt = $img.attr("alt");
          var size = alt ? alt.match("([0-9]+)x([0-9]+)") : null;
          if (!size) return;
          if ($img.width() < parseInt(size[1]) || $img.height() < parseInt(size[2])) {
            $img.attr("data-action", "zoom");
          }
          img_elem.onload = null;
        };
        if (img_elem.complete) {
          img_elem.onload();
        }
      });
    }

    canEditBlog() {
      return !!(this.site_info?.settings?.own || this.site_info?.privatekey || this.data?.demo);
    }

    checkPublishbar() {
      // Only a session that can actually sign gets the bar. It used to show
      // for plain visitors too: every siteInfo event re-ran this check, and
      // mid-update the freshly rebuilt db (new data.json "modified" stamp)
      // races the siteInfo still carrying the previous content.json stamp,
      // so the condition flipped true and the bar stuck until the next event.
      var can_sign = this.site_info?.settings?.own || this.site_info?.privatekey;
      if (can_sign && this.data != null && (this.blogLogo?.pendingPublish || this.blogFavicon?.needsPublish() || !this.data["modified"] || this.data["modified"] > this.site_info.content?.modified)) {
        $(".publishbar").addClass("visible");
      } else {
        $(".publishbar").removeClass("visible");
      }
    }

    publish() {
      if (!this.site_info?.settings?.own && !this.site_info?.privatekey) return false;
      var self = this;
      var logoChange = this.blogLogo?.pendingPublish;
      var faviconChange = this.blogFavicon?.pendingPublish;
      const draft = this.ownerDraft;
      var published = function(res) {
        self.log("Publish result:", res);
        if (res === "ok") self.acceptOwnerDraft(draft);
        if (res === "ok" && logoChange && self.blogLogo.pendingPublish === logoChange) {
          self.blogLogo.pendingPublish = null;
        }
        if (res === "ok" && faviconChange && self.blogFavicon.pendingPublish === faviconChange) {
          self.blogFavicon.pendingPublish = null;
        }
        self.checkPublishbar();
      };
      if (this.site_info.privatekey) {
        this.cmd("sitePublish", ["stored"], published);
      } else {
        this.cmd("wrapperPrompt", ["Enter your private key:", "password"], function(privatekey) {
          $(".publishbar .button").addClass("loading");
          self.cmd("sitePublish", [privatekey], function(res) {
            $(".publishbar .button").removeClass("loading");
            published(res);
          });
        });
      }
      return false;
    }

    applyPostdata(elem, post, full) {
      if (elem.hasClass("editing-object")) return;
      var title_hash = post.title.replace(/[#?& ]/g, "+").replace(/[+]+/g, "+");
      elem.data("object", "Post:" + post.post_id);
      const byXid = !!post.posting_xid;
      elem.toggleClass("xid-post", byXid);
      elem.children(".editable-edit").toggle(!byXid && this.canEditBlog());
      $(".posting-xid", elem).text(post.posting_xid || "").prop("hidden", !byXid);
      this.authors.setPostActions(elem[0], post);
      const title = $(".title .editable", elem);
      if (byXid) title.text(post.title);
      else title.html(post.title);
      title.attr("href", "?Post:" + post.post_id + ":" + title_hash).data("content", post.title);
      var date_published = Time.since(post.date_published || (+(new Date)) / 1000);
      // Normalize the preview separator without changing the Markdown in the editor.
      post = {...post, body: post.body.replace(/^\* \* \*/m, "---")};
      $(".more", elem).css("display", "none");
      if (post.body.match(/^---/m)) {
        date_published += " &middot; " + Time.readtime(post.body);
        $(".more", elem).css("display", "inline-block").attr("href", "?Post:" + post.post_id + ":" + title_hash);
      }
      $(".details .published", elem).html(date_published).data("content", post.date_published);
      if (post.comments > 0) {
        $(".details .comments-num", elem).css("display", "inline").attr("href", "?Post:" + post.post_id + ":" + title_hash);
        if (post.comments > 1) {
          $(".details .comments-num .num", elem).text(post.comments + " comments");
        } else {
          $(".details .comments-num .num", elem).text(post.comments + " comment");
        }
      } else {
        $(".details .comments-num", elem).css("display", "none");
      }

      if (post.votes > 0) {
        $(".like .num", elem).text(post.votes);
      } else if (post.votes === -1) {
        $(".like", elem).css("display", "none");
      } else {
        $(".like .num", elem).text("");
      }

      $(".like:not(.loading)", elem).toggleClass("active", !!post.voted);

      this.renderPostBody(elem, post, full, byXid);
    }

    renderPostBody(elem, post, full, byXid) {
      const target = $(".body", elem);
      if (target.data("content") === post.body && target.data("by-xid") === byXid) return;
      const body = full ? post.body : post.body.split("\n---\n", 1)[0];
      const rendered = Text.renderMarked(body, {byXid});
      // Delegates can author Markdown but cannot add scripts, controls or
      // data-editable attributes to an owner's page.
      const html = byXid ? DOMPurify.sanitize(rendered, {
        ALLOWED_TAGS: ["p", "h1", "h2", "h3", "h4", "h5", "h6", "br", "strong", "em", "del",
          "ol", "ul", "li", "table", "tr", "th", "td", "thead", "tbody", "hr", "blockquote", "code", "pre", "a", "img"],
        ALLOWED_ATTR: ["href", "src", "alt", "title"], ALLOW_DATA_ATTR: false
      }) : rendered;
      target.html(html).data("content", post.body).data("by-xid", byXid);
      this.addImageZoom(elem);
      Text.mountLockr(target[0]);
    }

    setLoadingProgress(percent, label) {
      var bar = document.getElementById("loading-bar-fill");
      var step = document.getElementById("loading-step");
      if (bar) bar.style.width = percent + "%";
      if (step) step.textContent = label;
    }

    hideLoading() {
      var overlay = document.getElementById("loading-overlay");
      if (overlay) {
        overlay.classList.add("fade-out");
        setTimeout(function() {
          if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
        }, 500);
      }
    }

    startLoadingTimeout() {
      var self = this;
      setTimeout(function() {
        if (self.initial_load) {
          self.setLoadingProgress(45, "Still loading the blog. You can retry if the connection has stalled.");
          var retry = document.getElementById("loading-retry");
          if (retry) retry.hidden = false;
        }
      }, 15000);
    }

    onCloseWebsocket() {
      this.opening = null;
    }

    onOpenWebsocket() {
      var self = this;
      const opening = this.opening = {};
      // EpixFrame refreshes existing watches itself on reconnect. Refresh
      // identity and check for late legacy files without routing a second time.
      if (this.watches?.posts) {
        this.cmd("siteInfo", {}, info => {
          if (this.opening !== opening || !info || info.error) return;
          this.setSiteinfo(info);
          this.migrateRecords();
        });
        return;
      }
      this.startLoadingTimeout();
      this.setLoadingProgress(10, "Fetching server info...");
      this.cmd("serverInfo", {}, function(ret) {
        if (self.opening !== opening) return;
        self.server_info = ret;
        var lang = ret.language || "en";
        self.setLoadingProgress(25, "Loading language...");
        loadLanguage(lang, function() {
          if (self.opening !== opening) return;
          self.setLoadingProgress(45, "Loading data...");
          self.cmd("siteInfo", {}, function(site_info) {
            if (self.opening !== opening) return;
            self.setLoadingProgress(65, "Loading site info...");
            self.setSiteinfo(site_info);
            self.loadData("new", function() {
              if (self.opening !== opening) return;
              self.setLoadingProgress(90, "Rendering page...");
              self.routeUrl(window.location.search.substring(1));
              // Migrate only after metadata and identity have loaded.
              self.migrateRecords();
            });
            translateDOM();
          });
          // Depends on site_info (it compares each commenter against our own
          // xid_directory), so it has to wait for siteInfo to land. Issued
          // alongside it, this dbQuery beat it on a fast node and rendered
          // comment rows against a null site_info.
          $.when(self.event_site_info).done(function() {
            if (self.opening === opening) self.loadLastcomments("noanim");
          });
        });
      });
    }

    getObject(elem) {
      return elem.parents("[data-object]:first");
    }

    getContent(elem, raw) {
      if (!raw) raw = false;
      var parts = this.getObject(elem).data("object").split(":");
      var type = parts[0];
      var id = parseInt(parts[1]);
      var content = elem.data("content");
      if (elem.data("editable-mode") === "timestamp") {
        content = Time.date(content, "full");
      }
      if (elem.data("editable-mode") === "simple" || raw) {
        return content;
      } else {
        return Text.renderMarked(content, {profile: type === "Site"});
      }
    }

    portableContent(type, elem, content) {
      if (type === "Site" || elem.data("editable") !== "body" || typeof content !== "string") return content;
      return window.SharedFiles?.portableText(content) ?? content;
    }

    saveContent(elem, content, cb) {
      if (!cb) cb = false;
      if (elem.data("deletable") && content === null) return this.deleteObject(elem, cb);
      var parts = this.getObject(elem).data("object").split(":");
      var type = parts[0];
      var id = parseInt(parts[1]);
      content = this.portableContent(type, elem, content);
      if (elem.data('editableMode') === "timestamp") {
        elem.data("content", Time.timestamp(content));
      } else {
        elem.data("content", content);
      }
      if (type === "Post" || type === "Site") {
        this.saveSite(elem, type, id, content, cb);
      } else if (type === "Comment") {
        this.saveComment(elem, type, id, content, cb);
      }
    }

    saveObjectFields(object, changes, cb) {
      var parts = object.data("object").split(":");
      var values = changes.map(change => {
        if (change.elem.data("editable-mode") === "timestamp") return Time.timestamp(change.content);
        return this.portableContent(parts[0], change.elem, change.content);
      });
      if (values.some((value) => typeof value === "number" && !Number.isFinite(value))) {
        this.cmd("wrapperNotification", ["error", "Enter a valid publication date."]);
        cb(false);
        return;
      }
      this.cmd("fileGet", ["data/data.json"], (res) => {
        var data;
        try { data = JSON.parse(res); } catch (error) {
          this.cmd("wrapperNotification", ["error", "Unable to read blog data. Your edits are still open."]);
          cb(false);
          return;
        }
        var target = parts[0] === "Site" ? data : data && Array.isArray(data.post) && data.post.find((post) => post.post_id === parseInt(parts[1]));
        if (!target) {
          this.cmd("wrapperNotification", ["error", "The edited post is no longer available. Your edits are still open."]);
          cb(false);
          return;
        }
        changes.forEach((change, i) => { target[change.elem.data("editable")] = values[i]; });
        this.writeData(data, (saved) => {
          if (!saved) { cb(false); return; }
          var html = changes.map(function(change, i) {
            change.elem.data("content", values[i]);
            var mode = change.elem.data("editable-mode");
            if (mode === "simple") return values[i];
            if (mode === "timestamp") return Time.since(values[i]);
            return Text.renderMarked(values[i], {profile: parts[0] === "Site"});
          });
          cb(html);
        }, parts[0] === "Post" ? parseInt(parts[1]) : null);
      });
    }

    saveSite(elem, type, id, content, cb) {
      var self = this;
      this.cmd("fileGet", ["data/data.json"], function(res) {
        var data = JSON.parse(res);
        if (type === "Post") {
          var post = null;
          for (var i = 0; i < data.post.length; i++) {
            if (data.post[i].post_id === id) {
              post = data.post[i];
              break;
            }
          }

          if (elem.data("editable-mode") === "timestamp") {
            content = Time.timestamp(content);
          }

          post[elem.data("editable")] = content;
        } else if (type === "Site") {
          data[elem.data("editable")] = content;
        }

        self.writeData(data, function(res) {
          if (cb) {
            if (res === true) {
              self.cleanupImages();
              if (elem.data("editable-mode") === "simple") {
                cb(content);
              } else if (elem.data("editable-mode") === "timestamp") {
                cb(Time.since(content));
              } else {
                cb(Text.renderMarked(content, {profile: type === "Site"}));
              }
            } else {
              cb(false);
            }
          }
        }, type === "Post" ? id : null);
      });
    }

    saveComment(elem, type, id, content, cb) {
      var self = this;
      this.log("Saving comment...", id);
      this.getObject(elem).css("height", "auto");
      // An edit is a new signed version of the same comment record (same
      // post_id), which the merge picks as the causally-latest. It can never
      // touch any other record.
      this.editRecord("comments.json", id, {body: content}, function(res) {
        if (res === true) {
          User.checkCert("updaterules");
          if (cb) cb(Text.renderMarked(content, {"sanitize": true}));
        } else {
          self.cmd("wrapperNotification", ["error", "Comment save error: " + res]);
          if (cb) cb(false);
        }
      });
    }

    deleteObject(elem, cb) {
      var self = this;
      if (!cb) cb = false;
      var parts = elem.data("object").split(":");
      var type = parts[0];
      var id = parseInt(parts[1]);

      if (type === "Post") {
        this.cmd("fileGet", ["data/data.json"], function(res) {
          var data = JSON.parse(res);
          var post = null;
          for (var i = 0; i < data.post.length; i++) {
            if (data.post[i].post_id === id) {
              post = data.post[i];
              break;
            }
          }
          if (!post) { if (cb) cb(false); return; }
          data.post.splice(data.post.indexOf(post), 1);

          self.writeData(data, function(res) {
            if (cb) cb(res === true);
            if (res === true) elem.slideUp();
          }, id);
        });
      } else if (type === "Comment") {
        // A delete is a signed tombstone (deleted:true), NOT an array removal:
        // absence is not deletion on the network, so only a tombstone hides the
        // comment. Blast radius is this one comment.
        this.editRecord("comments.json", id, {deleted: true}, function(res) {
          if (res === true) {
            elem.slideUp();
          }
          if (cb) cb(res === true);
        });
      }
    }

    writeBlogData(data, cb) {
      var self = this;
      if (!this.canEditBlog()) {
        if (cb) cb(false);
        return;
      }
      if (!cb) cb = null;
      if (!data) {
        return this.log("Data missing");
      }
      data.modified = Time.timestamp();
      var json_raw = unescape(encodeURIComponent(JSON.stringify(data, undefined, '\t')));
      this.cmd("fileWrite", ["data/data.json", btoa(json_raw)], function(res) {
        if (res === "ok") {
          self.data.modified = data.modified;
          if (cb) cb(true);
        } else {
          self.cmd("wrapperNotification", ["error", "File write error: " + res]);
          if (cb) cb(false);
        }
        self.checkPublishbar();
      });
    }

    // fileWrite saves a draft, while dbQuery can still return the last
    // signed root. Keep only locally edited fields over the live counts.
    withOwnerDrafts(rows, postId) {
      if (!this.ownerDraft) return rows;
      const posts = new Map(rows.map(row => [row.post_id, row]));
      for (const [id, change] of this.ownerDraft.posts) {
        if (postId != null && id !== postId) continue;
        if (change) posts.set(id, {...posts.get(id), ...change});
        else posts.delete(id);
      }
      return [...posts.values()].sort((a, b) => b.date_published - a.date_published);
    }

    acceptOwnerDraft(draft) {
      if (!draft || this.ownerDraft !== draft) return;
      this.ownerDraft = null;
      this.watches?.metadata?.refresh();
      this.watches?.posts?.refresh();
    }

    writeData(data, cb, postId) {
      if (!this.canEditBlog()) {
        if (cb) cb(false);
        return;
      }
      if (!data) return this.log("Data missing");
      this.writeBlogData(data, saved => {
        if (!saved) { if (cb) cb(false); return; }
        const profile = { ...this.ownerDraft?.profile, modified: data.modified };
        const posts = new Map(this.ownerDraft?.posts);
        if (postId == null) {
          const {title, description, links} = data;
          Object.assign(profile, {title, description, links});
        } else {
          const post = data.post.find(item => item.post_id === postId);
          posts.set(postId, post && {post_id: postId, title: post.title, body: post.body, date_published: post.date_published});
        }
        const draft = this.ownerDraft = {profile, posts};
        if (cb) cb(true);
        this.updateManifest(data, draft);
      });
    }

    updateManifest(data, draft) {
      const self = this;
      // Updating title in content.json
      this.cmd("fileGet", ["content.json"], function(content) {
        if (self.ownerDraft !== draft) return;
        content = content.replace(/"title": ".*?"/, '"title": "' + data.title + '"');
        content = unescape(encodeURIComponent(content));
        self.cmd("fileWrite", ["content.json", btoa(content)], function(res) {
          if (res !== "ok") {
            self.cmd("wrapperNotification", ["error", "Content.json write error: " + res]);
          }
          if (res === "ok" && self.site_info["privatekey"] && self.ownerDraft === draft) {
            self.cmd("siteSign", ["stored", "content.json"], function(res) {
              self.log("Sign result", res);
              if (res === "ok") self.acceptOwnerDraft(draft);
            });
          }
        });
      });
    }

    writePublish(inner_path, data, cb) {
      var self = this;
      this.cmd("fileWrite", [inner_path, data], function(res) {
        if (res !== "ok") {
          self.cmd("wrapperNotification", ["error", "File write error: " + res]);
          cb(false);
          return false;
        }
        self.cmd("sitePublish", {"inner_path": inner_path}, function(res) {
          if (res === "ok") {
            cb(true);
          } else {
            cb(res);
          }
        });
      });
    }

    // --- Signed-CRDT merge records (comments, votes) -----------------------
    // Each collection lives in its OWN merge file data/users/<dir>/<name>.json,
    // shaped { "record_format":"epix-orset-1", "post":[ <record>, ... ] } (the
    // array key is always "post"). The node UNION-merges every write with the
    // on-disk set and folds it to the live winners, so a blank/partial write can
    // never wipe another item, an edit is a superseding version, and a delete is
    // a signed tombstone. The client never does crypto - recordSign fills in
    // author + post_id + sign.

    recordUserDir() {
      return Page.site_info.xid_directory || Page.site_info.auth_address;
    }

    recordPath(collection) {
      return "data/users/" + this.recordUserDir() + "/" + collection;
    }

    recordContentPath() {
      return "data/users/" + this.recordUserDir() + "/content.json";
    }

    // A 128-bit random nonce (hex): the entropy that makes a nonce-based post_id
    // unique.
    randNonce() {
      var a = new Uint8Array(16);
      (window.crypto || window.msCrypto).getRandomValues(a);
      return Array.from(a).map(function(b) { return b.toString(16).padStart(2, "0"); }).join("");
    }

    // Read a collection's merge file (all signed record versions).
    getRecords(collection, cb) {
      Page.cmd("fileGet", {"inner_path": this.recordPath(collection), "required": false}, function(data) {
        var container = data ? JSON.parse(data) : null;
        if (!container || !container.post) {
          container = {"record_format": "epix-orset-1", "post": []};
        }
        cb(container);
      });
    }

    // Sign ONE record and write it to the collection's merge file, then publish
    // the user's content.json. The node union-merges the record into the on-disk
    // set (never overwriting other records) and signs+declares the merge file,
    // which propagates it. cb(true) on success.
    async ensureCloneUserRules(info) {
      if (!info.content?.cloned_from) return;
      const path = "data/users/content.json";
      const manifest = await this.cmd("fileGet", {inner_path: path, required: true});
      const signs = JSON.parse(manifest)?.signs;
      if (signs && Object.keys(signs).length) return;
      // Older nodes copied this template into the clone without signing it.
      // Only initialize the untouched template with the clone owner's key.
      if (!info.privatekey) throw new Error("The blog owner needs to sign the user rules.");
      const template = await this.cmd("fileGet", {
        inner_path: "data-default/users/content-default.json", required: true
      });
      if (!manifest || manifest !== template) throw new Error("The blog owner needs to review and sign the user rules.");
      const result = await this.cmd("sitePublish", {inner_path: path, privatekey: "stored"});
      if (result !== "ok") throw new Error("Could not publish the blog's user rules.");
    }

    // Return a publication step bound to the signer. A failed publish can
    // then be retried even if a local tombstone has hidden the original.
    async writeRecord(collection, record) {
      const info = this.site_info;
      const {address, auth_address} = info;
      const recordPath = this.recordPath(collection);
      const contentPath = this.recordContentPath();
      const post = collection === "posts.json";
      const checkIdentity = () => {
        if (this.site_info.auth_address !== auth_address || this.site_info.address !== address ||
            this.recordPath(collection) !== recordPath ||
            (post && !this.authors.canPost())) {
          throw new Error("Posting access or the selected identity changed. Please try again.");
        }
      };
      await this.ensureCloneUserRules(info);
      checkIdentity();
      const signed = await this.cmd("recordSign", post ? [record, recordPath] : [record]);
      checkIdentity();
      if (!signed?.sign || (post && signed.author !== auth_address)) {
        throw new Error("Could not sign the record with the selected identity.");
      }
      const context = (info.content?.address || address) + "/" + recordPath;
      if (post && record.post_id != null && (signed.xid_edit_of !== record.xid_edit_of ||
          signed.ctx !== context || Object.keys(record).some(key => signed[key] !== record[key]))) {
        throw new Error("The signed edit did not match the post. Update EpixNet and try again.");
      }
      const container = {record_format: "epix-orset-1", post: [signed]};
      const written = await this.cmd("fileWrite", [recordPath, Text.jsonEncode(container)]);
      if (written !== "ok") throw new Error("Could not write the signed record.");
      return async () => {
        checkIdentity();
        const published = await this.cmd("sitePublish", {inner_path: contentPath});
        if (published !== "ok") throw new Error("Could not sign and publish the changes.");
      };
    }

    async saveRecord(collection, record, cb) {
      let saved = false;
      try {
        const publish = await this.writeRecord(collection, record);
        await publish();
        saved = true;
      } catch (error) {
        this.log("saveRecord", collection, error);
        const detail = error instanceof Error ? error.message : "Could not sign and publish the changes.";
        this.cmd("wrapperNotification", ["error", $("<span>").text(detail).html()]);
      }
      if (cb) cb(saved);
      return saved;
    }

    // Build + sign a NEW version of an existing record (an edit or a tombstone)
    // carrying the SAME post_id so the merge supersedes prior versions. clock and
    // supersedes are derived from what is on disk so the fold orders it after
    // every version this device has seen.
    editRecord(collection, post_id, changes, cb) {
      var self = this;
      this.getRecords(collection, function(container) {
        var maxClock = 0, orig = null;
        container.post.forEach(function(r) {
          if (r.post_id === post_id) {
            if (r.clock > maxClock) maxClock = r.clock;
            if (!orig || (r.clock || 0) >= (orig.clock || 0)) orig = r;
          }
        });
        var record = {
          "post_id": post_id,
          "nonce": (orig && orig.nonce) ? orig.nonce : self.randNonce(),
          "clock": Math.max(maxClock + 1, Date.now()),
          "supersedes": maxClock,
          "deleted": changes.deleted === true,
          "date_added": orig ? orig.date_added : Time.timestamp()
        };
        var blog = changes.blog_post_id != null ? changes.blog_post_id : (orig ? orig.blog_post_id : null);
        if (blog != null) record["blog_post_id"] = blog;
        record["body"] = changes.deleted ? "" : (changes.body != null ? changes.body : (orig ? orig.body : ""));
        return self.saveRecord(collection, record, cb);
      });
    }

    // Cast (active) or retract (!active) a vote keyed directly by an integer
    // post_id. Re-voting supersedes the prior vote; a retract is a signed
    // tombstone. The integer post_id is BOTH the CRDT key and the target
    // table's post_id column, so no derivation is needed.
    saveVote(collection, post_id, active, cb) {
      var self = this;
      post_id = parseInt(post_id);
      this.getRecords(collection, function(container) {
        var maxClock = 0, orig = null;
        container.post.forEach(function(r) {
          if (r.post_id === post_id) {
            if (r.clock > maxClock) maxClock = r.clock;
            if (!orig || (r.clock || 0) >= (orig.clock || 0)) orig = r;
          }
        });
        var record = {
          "post_id": post_id,
          "nonce": (orig && orig.nonce) ? orig.nonce : self.randNonce(),
          "clock": Math.max(maxClock + 1, Date.now()),
          "supersedes": maxClock,
          "deleted": !active,
          "date_added": orig ? orig.date_added : Time.timestamp()
        };
        if (active) record["vote"] = 1;
        return self.saveRecord(collection, record, cb);
      });
    }

    // ADDITIVE, per-item idempotent migration of legacy data.json items into the
    // signed-CRDT merge files. Signs only legacy items not already present, and
    // NEVER strips data.json (that last-writer-wins write could clobber items
    // not yet synced). Sync-gated + re-runnable: it runs on load and whenever the
    // user's own data.json syncs, converging as data arrives. Only the user's OWN
    // directory is touched.
    migrateRecords() {
      var self = this;
      if (!(Page.site_info && Page.site_info.auth_address)) return;
      var inner = "data/users/" + this.recordUserDir() + "/data.json";
      Page.cmd("fileGet", {"inner_path": inner, "required": false}, function(data) {
        if (!data) return; // local miss: never create a blank, retry on next sync
        var legacy;
        try { legacy = JSON.parse(data); } catch (e) { return; }
        self.migrateComments((legacy && legacy.comment) || []);
        self.migratePostVotes((legacy && legacy.post_vote) || {});
        self.migrateCommentVotes((legacy && legacy.comment_vote) || {});
      });
    }

    // Sign a batch of records and union-write them to a collection with ONE
    // publish. Additive - the node merges, so this never removes anything.
    migrateBatch(collection, records, cb) {
      var self = this;
      var signed = [];
      var i = 0;
      var signNext = function() {
        if (i >= records.length) {
          if (!signed.length) { if (cb) cb(); return; }
          var merged = {"record_format": "epix-orset-1", "post": signed};
          Page.cmd("fileWrite", [self.recordPath(collection), Text.jsonEncode(merged)], function() {
            Page.cmd("sitePublish", {"inner_path": self.recordContentPath()}, function(res) {
              self.log("migrate published", collection, signed.length, res);
              if (cb) cb();
            });
          });
          return;
        }
        Page.cmd("recordSign", [records[i++]], function(s) {
          if (s && !s.error) signed.push(s);
          signNext();
        });
      };
      signNext();
    }

    migrateComments(items) {
      var self = this;
      if (!items.length) return;
      this.getRecords("comments.json", function(container) {
        var have = {};
        container.post.forEach(function(r) { have[r.post_id] = true; });
        var records = [];
        items.forEach(function(c) {
          if (!c || c.comment_id == null || have[c.comment_id]) return;
          records.push({
            "post_id": c.comment_id,          // keep legacy id (idempotency + continuity)
            "nonce": self.randNonce(),
            "clock": 1,
            "supersedes": 0,
            "deleted": false,
            "blog_post_id": c.post_id,        // the blog post this comment is on
            "body": c.body != null ? c.body : "",
            "date_added": c.date_added
          });
        });
        self.migrateBatch("comments.json", records);
      });
    }

    migratePostVotes(votes) {
      var self = this;
      var keys = Object.keys(votes);
      if (!keys.length) return;
      this.getRecords("post_votes.json", function(container) {
        var have = {};
        container.post.forEach(function(r) { have[r.post_id] = true; });
        var records = [];
        keys.forEach(function(k) {
          if (have[parseInt(k)]) return;
          records.push({
            "post_id": parseInt(k),           // blog post id = CRDT key + column
            "nonce": self.randNonce(),
            "vote": 1,
            "clock": 1,
            "supersedes": 0,
            "deleted": false,
            "date_added": Time.timestamp()
          });
        });
        self.migrateBatch("post_votes.json", records);
      });
    }

    migrateCommentVotes(votes) {
      var self = this;
      var keys = Object.keys(votes);
      if (!keys.length) return;
      this.getRecords("comment_votes.json", function(container) {
        var have = {};
        container.post.forEach(function(r) { if (r.comment_uri != null) have[r.comment_uri] = true; });
        var records = [];
        keys.forEach(function(k) {
          if (have[k]) return;
          records.push({
            "key": k,                         // comment_uri -> derived post_id
            "comment_uri": k,                 // app column
            "nonce": self.randNonce(),
            "vote": votes[k],
            "clock": 1,
            "supersedes": 0,
            "deleted": false,
            "date_added": Time.timestamp()
          });
        });
        self.migrateBatch("comment_votes.json", records);
      });
    }

    submitPostVote(e) {
      var self = this;
      if (!User.requireXid(function() { self.submitPostVote(e); })) {
        return false;
      }

      var elem = $(e.currentTarget);
      elem.toggleClass("active").addClass("loading");
      var active = elem.hasClass("active");
      var post_id = elem.attr("id").match("_([0-9]+)$")[1];

      // Optimistic count update.
      var current_num = parseInt(elem.find(".num").text());
      if (!current_num) current_num = 0;
      elem.find(".num").text(active ? current_num + 1 : (current_num > 1 ? current_num - 1 : ""));

      // A vote is a signed record keyed by the (integer) blog post_id: casting
      // supersedes any prior vote, retracting writes a tombstone. The node
      // union-merges, so this can never wipe the user's other votes - the old
      // blank-default sync guard is gone.
      this.saveVote("post_votes.json", post_id, active, function(res) {
        elem.removeClass("loading");
        if (res !== true) {
          // Revert the optimistic UI on a hard failure.
          elem.toggleClass("active", !active);
          elem.find(".num").text(current_num > 0 ? current_num : "");
        }
        self.log("post vote result", res);
      });
      return false;
    }

    cleanupImages() {
      var self = this;
      this.cmd("fileGet", ["data/data.json"], function(data) {
        Page.cmd("fileList", "data/img", function(files) {
          for (var i = 0; i < files.length; i++) {
            var file = files[i];
            if (file.indexOf("post_") !== 0) continue;
            if (data.indexOf(file) === -1) {
              self.log("Deleting image", file, "...");
              self.cmd("fileDelete", "data/img/" + file);
            }
          }
        });
      });
    }

    onRequest(cmd, message) {
      if (cmd === "setSiteInfo") {
        this.actionSetSiteInfo(message);
      } else {
        this.log("Unknown command", message);
      }
    }

    actionSetSiteInfo(message) {
      // A file notification can beat the siteInfo reply. It has no reliable
      // ownership or identity snapshot. The initial watches read all rows.
      if (!this.site_info || !message.params) return;
      this.setSiteinfo(message.params);
      this.checkPublishbar();
    }

    reloadPosts() {
      for (const watch of Object.values(this.watches || {})) watch.refresh();
    }

    setSiteinfo(site_info) {
      var previous = this.site_info;
      var incoming_event = site_info?.event;
      if (previous && site_info) {
        site_info = Object.assign({}, previous, site_info);
        site_info.settings = Object.assign({}, previous.settings, site_info.settings);
      }
      if (previous && previous.auth_address !== site_info.auth_address) window.SharedFiles?.cancelAttachments?.(document);
      this.site_info = site_info;
      this.blogFavicon?.refresh();
      if (previous && (previous.settings?.own !== site_info.settings?.own || previous.privatekey !== site_info.privatekey)) {
        const canEdit = this.canEditBlog();
        if (!canEdit) this.acceptOwnerDraft(this.ownerDraft);
        $(".posts .button.new").css("display", canEdit ? "inline-block" : "none");
        $(".left > .editable-edit, .post:not(.xid-post) > .editable-edit").css("display", canEdit ? "" : "none");
        this.checkPublishbar();
      }
      this.authors?.refresh();
      this.blogLogo?.refresh(incoming_event?.[0] === "file_done" &&
        (incoming_event[1] === "img/avatar.svg" || incoming_event[1] === "content.json"));
      this.event_site_info.resolve(site_info);
      var post_page = $("body").hasClass("page-post");
      var identity_changed = !previous || previous.auth_address !== site_info.auth_address ||
        previous.xid_directory !== site_info.xid_directory || previous.cert_user_id !== site_info.cert_user_id;
      if (previous && identity_changed && this.watches?.posts) {
        // Bind the fresh reader to the vote query and retire the old read.
        if (post_page) this.pagePost();
        else this.pageMain();
        this.watches.comments?.refresh();
      }
      if (identity_changed || incoming_event?.[0] === "cert_changed") {
        // Show the selected reader's badge on the homepage too, without
        // opening the identity picker just because someone is reading.
        User.checkCert({ prompt: post_page });
      }
      // A late sync of our own data.json may bring legacy items to migrate.
      if (incoming_event?.[0] === "file_done" && site_info.auth_address &&
          incoming_event[1] === "data/users/" + this.recordUserDir() + "/data.json") {
        this.migrateRecords();
      }
      if (incoming_event?.[0] === "cert_changed" && site_info.cert_user_id) this.refreshIdentity();
    }

    refreshIdentity() {
      this.initFollowButton();
      // The user just connected their xID: their signing key is available, so
      // run the additive migration for any legacy items.
      this.migrateRecords();
      var mentions_menu_elem = this.follow.feeds["Username mentions"] ? this.follow.feeds["Username mentions"][1] : null;
      if (mentions_menu_elem) {
        setTimeout(function() {
          if (!mentions_menu_elem.hasClass("selected")) {
            mentions_menu_elem.trigger("click");
          }
        }, 100);
      }
    }
  }

  const bodyEditors = ".xid-composer textarea[name=body], .comment-textarea, .comment textarea.editor";
  window.SharedFiles?.installPaste(document, bodyEditors);
  window.SharedFiles?.installAttachments?.(document, bodyEditors);
  window.Page = new EpixBlog();

})();
