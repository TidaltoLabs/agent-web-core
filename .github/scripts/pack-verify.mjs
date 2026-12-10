import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const rootDir = process.cwd();
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-web-core-pack-"));
const packDir = path.join(tmpDir, "tarballs");
const consumerDir = path.join(tmpDir, "consumer");
fs.mkdirSync(packDir, { recursive: true });
fs.mkdirSync(consumerDir, { recursive: true });

try {
  // 1. 先构建双包并打 tarball（pnpm pack 会自动将 workspace:^ 重写为精确版本范围）
  execFileSync("pnpm", ["run", "build"], { cwd: rootDir, stdio: "inherit" });
  const pkgPaths = [
    path.join(rootDir, "packages/agent-client"),
    path.join(rootDir, "packages/agent-state"),
  ];
  const tarballs = [];
  for (const dir of pkgPaths) {
    execFileSync("pnpm", ["pack", "--pack-destination", packDir], { cwd: dir, stdio: "inherit" });
  }
  for (const name of fs.readdirSync(packDir)) {
    if (name.endsWith(".tgz")) {
      tarballs.push(path.join(packDir, name));
    }
  }
  assert.equal(tarballs.length, 2, `Expected 2 tarballs, got ${tarballs.length}`);

  // 2. 解包校验 tarball 内不含 workspace: 且必需元数据/构建文件齐全
  for (const tgz of tarballs) {
    const entries = execFileSync("tar", ["-tf", tgz], { encoding: "utf8" })
      .split(/\r?\n/)
      .filter(Boolean);
    for (const required of [
      "package/package.json",
      "package/dist/index.js",
      "package/dist/index.d.ts",
      "package/README.md",
      "package/LICENSE",
      "package/NOTICE",
    ]) {
      assert.ok(entries.includes(required), `Missing ${required} in ${path.basename(tgz)}`);
    }
    const pkgContent = execFileSync("tar", ["-xOf", tgz, "package/package.json"], { encoding: "utf8" });
    assert.ok(!pkgContent.includes("workspace:"), `Unresolved workspace: protocol found in ${path.basename(tgz)}`);
  }

  // 3. 在隔离消费者目录安装并运行 ESM 导入与核心状态机冒烟
  const dependencies = {};
  const overrides = {};
  const clientTgz = tarballs.find((t) => path.basename(t).startsWith("tidaltolabs-agent-client-"));
  const stateTgz = tarballs.find((t) => path.basename(t).startsWith("tidaltolabs-agent-state-"));
  assert.ok(clientTgz && stateTgz, "Missing client or state tarball");
  dependencies["@tidaltolabs/agent-client"] = `file:${clientTgz}`;
  dependencies["@tidaltolabs/agent-state"] = `file:${stateTgz}`;
  overrides["@tidaltolabs/agent-client"] = "$@tidaltolabs/agent-client";

  const localProtocolDir = path.join(rootDir, "node_modules/@tidaltolabs/agent-protocol");
  if (fs.existsSync(localProtocolDir)) {
    const protoPack = execFileSync("npm", ["pack", "--ignore-scripts", localProtocolDir, "--pack-destination", packDir], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "inherit"],
    }).trim().split(/\r?\n/).pop();
    if (protoPack) {
      const protoTgz = path.join(packDir, protoPack);
      dependencies["@tidaltolabs/agent-protocol"] = `file:${protoTgz}`;
      overrides["@tidaltolabs/agent-protocol"] = "$@tidaltolabs/agent-protocol";
    }
  }

  fs.writeFileSync(
    path.join(consumerDir, "package.json"),
    JSON.stringify({ name: "consumer-smoke", private: true, type: "module", dependencies, overrides }, null, 2)
  );
  execFileSync("npm", ["install", "--ignore-scripts", "--no-audit", "--no-fund"], {
    cwd: consumerDir,
    stdio: "inherit",
  });

  const smokeCode = `
    import assert from "node:assert/strict";
    import { AgentClient } from "@tidaltolabs/agent-client";
    import { TurnController, TaskBoardController } from "@tidaltolabs/agent-state";
    const client = new AgentClient({ fetchImpl: async () => new Response("[]") });
    const turn = new TurnController();
    turn.applyFrame({ event: "hitl_request", seq: 1, payload: { seq: 1, requestId: "r1", kind: "approval", prompt: "ok?", options: [] } });
    assert.equal(turn.buildHitlResolution("approve")?.approved, true);
    const board = new TaskBoardController();
    assert.equal(typeof board.startAutoRefresh, "function");
    assert.ok(client);
    console.log("ESM consumer smoke OK");
  `;
  execFileSync("node", ["--input-type=module", "-e", smokeCode], {
    cwd: consumerDir,
    stdio: "inherit",
  });
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
