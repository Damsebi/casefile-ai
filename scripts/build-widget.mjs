import { build } from "esbuild";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const root = new URL("../", import.meta.url);
const [template, css, bundle] = await Promise.all([
  readFile(new URL("widget/index.html", root), "utf8"),
  readFile(new URL("widget/styles.css", root), "utf8"),
  build({
    entryPoints: [fileURLToPath(new URL("widget/app.mjs", root))],
    bundle: true,
    minify: true,
    format: "esm",
    platform: "browser",
    write: false,
  }),
]);
const script = bundle.outputFiles[0].text.replace(/<\/script/gi, "<\\/script");
const html = template.replace("<!-- styles -->", () => `<style>${css}</style>`)
  .replace("<!-- script -->", () => `<script type="module">${script}</script>`);
const output = new URL("dist/", root);
await mkdir(output, { recursive: true });
await writeFile(new URL("exhibition-room.html", output), html);
