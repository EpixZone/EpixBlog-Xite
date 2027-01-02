const fs = require("node:fs");
const path = require("node:path");

// Keep the editor configuration between AlloyEditor and the Markdown tools.
function editorScript() {
  return ["alloy-editor-all-min.js", "alloy-editor-config.js", "easymde.min.js", "to-markdown.js"]
    .map(file => fs.readFileSync(path.join(__dirname, file), "utf8"))
    .join("\n;\n");
}

if (require.main === module) {
  fs.writeFileSync(path.join(__dirname, "all.js"), editorScript());
}

module.exports = editorScript;
