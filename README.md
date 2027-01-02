# Epix Blog

Publish your thoughts, uncensored. A decentralized blogging platform on [EpixNet](https://epixnet.io).

## Features

- Markdown and rich text editing with selection-based formatting controls
- Code syntax highlighting
- Image zoom and optional video embeds
- Owner-managed xID posting access for linked devices
- Per-user comments with xID authentication
- Like/vote system for posts and comments
- Follow subscriptions for updates
- Cloneable — anyone can spin up their own blog
- 8 language translations

## Structure

```
epix18l0gy59ka9ka89wm9mwsspfmkcv9tvf7g0cs6f/
├── index.html
├── content.json
├── dbschema.json          # EpixBlog DB (v2)
├── LICENSE                # MIT
├── css/
│   └── all.css            # Bundled stylesheet
├── alloy-editor/          # WYSIWYG editor
│   ├── all.css
│   └── all.js
├── js/
│   ├── EpixBlog.js        # Main app (extends EpixFrame)
│   ├── Comments.js        # Comment system
│   ├── lib/               # jQuery, EpixFrame, marked, highlight, zoom, identicon
│   └── utils/             # InlineEditor, Meditor, User, Follow, etc.
├── languages/             # de, es, fr, it, nl, pl, pt-br, zh
├── data/
│   └── data.json          # Blog posts and settings
└── data-default/
    ├── data.json           # Template for cloned blogs
    └── users/
        └── content-default.json
```

## Posting from multiple devices

1. As the blog owner, open **Posting access** in the sidebar or mobile menu. Enter a registered xID such as `alice.epix`, choose **Allow posting**, and confirm to sign and publish the updated rules.
2. On each device, connect an identity linked to that xID. On the home page choose **Post as alice.epix**, enter the title and Markdown body, and choose **Sign and publish**. Each device uses its own identity key. Keep the blog private key on the owner device.
3. On the home page or the post itself, choose **Edit** to change the title and Markdown, then **Sign and publish**. The post keeps its link, publication date, comments and votes. Choose **Delete** and confirm to remove it from the blog. Signed history remains on the network.
4. As the owner, choose **Remove access** or authorize a different xID. After you confirm, EpixBlog automatically syncs posts and comments before changing access. The former author can still comment. Archived posts keep their bylines, links and comment threads and stay read-only even if the same xID regains access.

If the blog is paused, the sync fails, or EpixBlog receives no confirmation within two minutes, posting access stays unchanged. Retry the same action to start a fresh sync.

The owner can authorize one xID at a time. The grant lives in the signed `data/users/content.json` include and permits a `posts.json` merge file in just that xID's directory. The owner keeps the original **Add new post** and editing controls for `data/data.json`.

Editing or deleting from another linked device requires a node with `serverInfo.xid_record_edits` enabled. Both devices must still be linked to the xID. The new signature references the creator's signature, publicly linking the two devices. On older nodes, use the original device.

When access changes, the owner signs a snapshot of the outgoing author's synced posts and comments in the same update that removes posting permission. New readers can see this history even if the node rejects the former author's old manifest. A later edit or deletion takes precedence over the saved copy of that comment. The snapshot cannot include entries the owner has never received. If a declared file is missing from the index or the rules would exceed the transfer limit, the change stops before writing.

## Live updates

The blog uses EpixFrame’s `watchDbQuery` to keep posts, replies, recent comments, blog details and votes current. A tab catches up when it becomes visible or the wrapper reconnects. While an inline editor is open, that section keeps the draft and checks for changes again after save or cancel. Permission checks and signing still read fresh records when needed.

## Blog logo

A blog using the template logo shows its domain's xID avatar when the signed domain points back to the blog. Owners can open **Blog logo** in the sidebar (under the menu on mobile) to choose their own xID avatar or upload an image. Use **Sign & Publish new content** to share the logo with readers. **Use blog default** restores the original behavior.

When an xID profile uses the public xID Lockr, a visible badge, comment
or blog logo requests just that picture through EpixNet. The node verifies
the signed file and its revision before showing it. Other Lockr files stay
outside this permission. Existing web avatars keep their usual display path.

## Share files and films

Choose **Attach from Lockr** in the editor to select existing files. You
can also drop files or paste a screenshot into the draft. Choose the
destination in Lockr and review the file permissions before uploading.
When the links appear, review the draft before publishing the post or comment.
Cancel a pending attachment to keep editing without it.

Thumbnail creation is off by default. In **Review attachments**, check
**Create thumbnails for these images and videos** for this batch only.
For a shared public file, choose **…** then **Show thumbnail** to view
the small image or video poster. Unlock private thumbnails in Lockr.

Paste a copied xID picture or Lockr file address into a post or comment.
The rich text and Markdown editors convert recognized links to `epix://`.
Delegated authors can share links the same way.

The reader uses their own EpixNet port. Signed xID pictures load on demand
and stay pinned to the copied revision. Code examples and other URLs keep
their original text.

For other Lockr files, **Show** requests read permission for the source
Lockr. After approval, the viewer checks the manifest, catalog and selected
public file. It supports images, audio, video and PDFs. Use **Open in Lockr**
for encrypted files. Keep password links private and send the password
separately.

Paste a DeFlix film link (`epix://<address>/?Watch/<id>`) or a signed
media link from another Xite (`epix://<address>/<path>?sha512=<digest>`).
You can also paste the local URL from your browser. Choose **Show** and
approve the source Xite to start streaming. For a film link,
**Open source Xite** takes you to the original film page.

The [EpixFiles viewer](https://github.com/EpixZone/epixframe) reopens
visible previews when the read grant, file and any required viewer are
already on the node. Missing files stay behind **Show**. Reopening never
downloads missing content or asks for access. Only the configured xID
photo slot can load without a grant.
See `js/utils/SharedFiles.js` for the integration.

Choose **Show** for images, audio, video and PDFs. **Download** saves a ZIP
through the browser. For a Lockr ID, a filename in the Markdown link title
can suggest an icon before access is granted. The signed catalog determines
the file type. Opening the page never saves an archive.

Choose **…** then **Open source lockr** to open that file in the owner's
Lockr. A personal Lockr is an independent clone of the template. Only the
owner sees file management controls. For ordinary signed paths and user
slots, **Open source Xite** opens the publishing Xite.

**×** closes the preview. For optional downloads, EpixNet asks before
removing the local copy. Dismiss the prompt to keep it. Leaving the page
keeps your downloads.

Select the signal bars on an audio or video player to see downloaded
chunks, buffering, speed and peer details.

Include `js/lib/epix-files.js`, `js/utils/SharedFiles.js` and
`lockr-worker.js` when signing a release. Keep the worker local so it
can serve ranges from this Xite. Only PDFs need the optional Epix Lockr
Xite declared in `content.json`. EpixNet asks before downloading it.
The viewer loads three [pinned scripts from Epix Lockr](https://github.com/EpixZone/EpixLockr-Xite/blob/3d73aba10d6df2527fcb6f74e19415023ac2f9f8/docs/shared-viewer.md)
from the installed copy. Update the address and all three hashes together
when changing releases.

## Tab icon

Owners can open **Tab icon (favicon)** in the same sidebar to use the current blog logo, upload a PNG, JPEG or WebP, or restore the original tab icon. Choose **Sign & Publish new content**, then reopen the blog tab to see the new icon in the browser. An uploaded icon stays with the blog when it is shared.

## Database

- **File:** `data/epixblog.db`
- **Tables:** `post`, `xid_post`, `archived_post`, `comment`, `comment_record`, `archived_comment`, `comment_vote`, `post_vote`

## Prepare the editor for publication

Run `node alloy-editor/build.cjs` from the repository root after checkout and
after changing any editor script. It creates `alloy-editor/all.js`, the file
the blog loads when you start editing. Git ignores this generated file.
Include it when signing and publishing the blog. The command only builds
the editor and leaves your content and signatures untouched.

## Tech Stack

- Vanilla ES6 JavaScript
- jQuery + Alloy Editor
- EpixFrame WebSocket bridge
- marked.js + highlight.js
- DOMPurify 3.5.1 for xID Markdown, vendored from `dompurify/dist/purify.min.js` with the [license](js/lib/DOMPurify-LICENSE)
- All JS wrapped in IIFEs

## License

MIT

## Tests

Use Node.js 22.13+ for built-in SQLite support and run the dependency-free tests with `node --test tests/*.test.cjs`.

The editing browser suite uses the real page and editor libraries with an in-memory EpixFrame file store. It covers grouped saves, cancel/retry behavior, lazy loading, navigation blocking, comment saves, mobile controls, and selection-based formatting in both editor views:

```sh
npm install --prefix /tmp/epixblog-browser-tests playwright
/tmp/epixblog-browser-tests/node_modules/.bin/playwright install chromium
EPIX_BROWSER_TEST_TOOLS=/tmp/epixblog-browser-tests/node_modules node tests/editing-browser.cjs
EPIX_BROWSER_TEST_TOOLS=/tmp/epixblog-browser-tests/node_modules node --test tests/live-browser.cjs
```

The live browser tests drive the bundled EpixFrame through a local wrapper fixture. They check list changes during editing, deletions, and recovery of a thread with an unsent reply.

Set `EPIX_BROWSER_TEST_OUTPUT` to a directory to save screenshots.
