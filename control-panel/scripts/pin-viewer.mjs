// Writes the sha384 of the viewer's script and stylesheet into its page (Subresource Integrity).
// Run after changing public/viewer/viewer.js or viewer.css: npm run viewer:pin
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

const dir = new URL("../public/viewer/", import.meta.url);
let html = readFileSync(new URL("index.html", dir), "utf8");
for (const file of ["viewer.js", "viewer.css"]) {
  const hash = createHash("sha384").update(readFileSync(new URL(file, dir))).digest("base64");
  html = html.replace(new RegExp(`"${file.replace(".", "\\.")}" integrity="sha384-[^"]*"`), `"${file}" integrity="sha384-${hash}"`);
}
writeFileSync(new URL("index.html", dir), html);
console.log("Pinned viewer.js and viewer.css in public/viewer/index.html");
