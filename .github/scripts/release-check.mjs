import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
if (args.length < 1 || args.length > 2) {
  console.error("Usage: node .github/scripts/release-check.mjs <tag> [output-notes-path]");
  process.exit(1);
}

const rawTag = args[0].trim();
const expectedVersion = rawTag.startsWith("v") ? rawTag.slice(1) : rawTag;
const outputNotesPath = args[1]?.trim() || "";

const pkgDirs = ["packages/agent-client", "packages/agent-state"];
for (const pkgDir of pkgDirs) {
  const pkgPath = path.join(pkgDir, "package.json");
  const pkgJson = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
  if (pkgJson.version !== expectedVersion) {
    console.error(`Version mismatch in ${pkgPath}: expected ${expectedVersion}, got ${pkgJson.version}`);
    process.exit(1);
  }
  for (const requiredFile of ["README.md", "LICENSE", "NOTICE"]) {
    const filePath = path.join(pkgDir, requiredFile);
    if (!fs.existsSync(filePath)) {
      console.error(`Missing ${requiredFile} in ${pkgDir}`);
      process.exit(1);
    }
  }
}

const changelogPath = path.resolve("CHANGELOG.md");
if (!fs.existsSync(changelogPath)) {
  console.error("Missing root CHANGELOG.md");
  process.exit(1);
}

const changelog = fs.readFileSync(changelogPath, "utf8");
const escaped = expectedVersion.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// 严格限定版本号边界，避免 1.2.0 误匹配 ## [1.2.0-rc.2] 等预发布节标题
const sectionRegex = new RegExp(
  `^##\\s+(?:\\[${escaped}\\]|${escaped})(?:[ \\t:(][^\\n]*)?\\r?\\n([\\s\\S]*?)(?=\\n##\\s+|$(?![\\s\\S]))`,
  "m"
);
const match = changelog.match(sectionRegex);
if (!match || !match[1]?.trim()) {
  console.error(`CHANGELOG.md does not contain a non-empty section for ${expectedVersion}`);
  process.exit(1);
}

const notes = `# Release v${expectedVersion}\n\n${match[1].trim()}\n`;
if (outputNotesPath) {
  fs.mkdirSync(path.dirname(path.resolve(outputNotesPath)), { recursive: true });
  fs.writeFileSync(outputNotesPath, notes, "utf8");
}

console.log(`Verified release v${expectedVersion} for agent-web-core workspace packages`);
