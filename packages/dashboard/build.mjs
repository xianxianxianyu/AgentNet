import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC_DIR = path.join(__dirname, "src");
const DIST_DIR = path.join(__dirname, "dist");

const STATIC_FILES = ["index.html", "styles.css", "pixel-sprites.js", "app.js", "icon.svg"];

function assertStandaloneInvariants(file, content) {
  if (/from\s+["'][^"']*packages\/(daemon|protocol)/.test(content) || /\bimport\s+[^;]*\.\.\/daemon\b/.test(content)) {
    throw new Error(`Dashboard isolation violation in ${file}: forbidden daemon/protocol import`);
  }
  if (/from\s+["']node:/.test(content)) {
    throw new Error(`Dashboard isolation violation in ${file}: forbidden Node builtin import`);
  }
  const externalUrls = content.match(/https?:\/\/(?!(?:127\.0\.0\.1|localhost)\b)[A-Za-z0-9.-]+/g) || [];
  if (externalUrls.length > 0 && file !== "icon.svg") {
    throw new Error(`Dashboard CSP violation in ${file}: external URL(s) detected: ${externalUrls.join(", ")}`);
  }
}

export function buildDashboard({ srcDir = SRC_DIR, distDir = DIST_DIR } = {}) {
  fs.rmSync(distDir, { recursive: true, force: true });
  fs.mkdirSync(distDir, { recursive: true });

  const built = [];
  for (const name of STATIC_FILES) {
    const srcPath = path.join(srcDir, name);
    const destPath = path.join(distDir, name);
    const content = fs.readFileSync(srcPath, "utf8");
    assertStandaloneInvariants(name, content);
    fs.writeFileSync(destPath, content, "utf8");
    built.push({
      file: name,
      bytes: Buffer.byteLength(content, "utf8"),
    });
  }
  return { ok: true, distDir, built };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const result = buildDashboard();
  console.log(JSON.stringify(result, null, 2));
}
