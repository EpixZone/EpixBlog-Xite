(function() {

  class Renderer extends marked.Renderer {
    link(href, title, text) {
      // Pass validated links through the delegate sanitizer as inert fragments.
      if (this.options.byXid) {
        // Marked escapes ampersands in angle-bracket links before calling us.
        const link = href.replace(/&amp;/g, "&");
        if (window.Text.isLockr(link)) href = "#" + link;
      }
      return super.link(href, title, text);
    }

    image(href, title, text) {
      if (window.Text.isLockr(href)) return this.link(href, title, text || href);
      if (!this.options.sanitize) return super.image(href, title, text);
      const literal = href.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
      return "<code>![" + text + "](" + literal + ")</code>";
    }
  }

  class Text {
    toColor(text) {
      var hash = 0;
      for (var i = 0; i < text.length; i++) {
        hash += text.charCodeAt(i) * i;
      }
      if (Page.server_info && Page.server_info.user_settings && Page.server_info.user_settings.theme === "dark") {
        return "hsl(" + (hash % 360) + ",80%,80%)";
      } else {
        return "hsl(" + (hash % 360) + ",30%,50%)";
      }
    }

    isLockr(href) {
      const files = window.SharedFiles;
      return files?.acceptsLink(href);
    }

    mountLockr(body) {
      if (!window.SharedFiles || !body) return;
      for (const link of body.querySelectorAll('a[href^="#epix://"]')) {
        const href = link.getAttribute("href").slice(1);
        if (this.isLockr(href)) link.setAttribute("href", href);
      }
      window.SharedFiles.mount(body);
    }

    renderMarked(text, options) {
      if (!options) options = {};
      options["gfm"] = true;
      options["breaks"] = true;
      if (!options.profile) {
        options.renderer = window.renderer;
        text = window.SharedFiles?.portableText(text) ?? text;
      }
      text = text.replace(/((?<=\s|^)http[s]?:\/\/.*?)(?=\s|$)/g, '<$1>');
      text = marked(text, options);
      text = text.replace(/(https?:\/\/)%5B(.*?)%5D/g, '$1[$2]');
      return text;
    }

    fixLink(link) {
      return link;
    }

    toUrl(text) {
      return text.replace(/[^A-Za-z0-9]/g, "+").replace(/[+]+/g, "+").replace(/[+]+$/, "");
    }

    fixReply(text) {
      return text.replace(/(>.*\n)([^\n>])/gm, "$1\n$2");
    }

    toEpixAddress(text) {
      return text.replace(/[^A-Za-z0-9.]/g, "");
    }

    encodeFile(text) {
      const bytes = new TextEncoder().encode(text);
      let binary = "";
      for (let offset = 0; offset < bytes.length; offset += 8192) {
        binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
      }
      return btoa(binary);
    }

    jsonEncode(obj) {
      return this.encodeFile(JSON.stringify(obj, undefined, '\t'));
    }

    formatUsername(username) {
      if (!username) return "Anonymous";
      if (username.match(/^epix1[a-z0-9]{38,}$/)) {
        return username.substring(0, 16) + "...";
      }
      return username;
    }
  }

  window.is_proxy = (window.location.pathname === "/");
  window.renderer = new Renderer();
  window.Text = new Text();

})();
