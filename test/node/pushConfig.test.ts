import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

// Runs the real script with a stand-in `npx`, so wrangler is never called.
const script = resolve("scripts/push-config.mjs");
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "push-config-"));
  mkdirSync(join(dir, "bin"));
  mkdirSync(join(dir, "tmp"));
  copyFileSync("source-urls.example.research.json", join(dir, "source-urls.json"));
  copyFileSync("private-config.example.json", join(dir, "private-config.json"));
  fakeNpx(0);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function fakeNpx(exitCode: number) {
  const file = join(dir, "bin", "npx");
  // $5 is the KV key and $7 the file being uploaded.
  writeFileSync(file, `#!/bin/sh\necho "$5 $(stat -c %a "$7")" >> "${dir}/pushed"\nexit ${exitCode}\n`);
  chmodSync(file, 0o755);
}
function run() {
  const res = spawnSync(process.execPath, [script], {
    cwd: dir,
    encoding: "utf8",
    env: { ...process.env, PATH: join(dir, "bin") + delimiter + process.env.PATH, TMPDIR: join(dir, "tmp") },
  });
  let pushed = "";
  try {
    pushed = readFileSync(join(dir, "pushed"), "utf8");
  } catch {}
  return { status: res.status, output: res.stdout + res.stderr, pushed };
}

describe.skipIf(process.platform !== "linux")("config:push", () => {
  it("accepts the example config that ships with the repo", () => {
    const { status, output, pushed } = run();
    expect(output).not.toContain("invalid");
    expect(status).toBe(0);
    expect(pushed).toContain("config:source-urls");
    expect(pushed).toContain("config:profile 600"); // the profile is private
  });

  it("pushes nothing when either file is invalid", () => {
    writeFileSync(join(dir, "private-config.json"), JSON.stringify({ name: "A", background: "b" }));
    const { status, output, pushed } = run();
    expect(status).toBe(1);
    expect(output).toContain("missing required field: interests");
    expect(pushed).toBe("");
  });

  it("does not leave the profile in the temp folder when wrangler fails", () => {
    rmSync(join(dir, "source-urls.json"));
    fakeNpx(1);
    const { status, pushed } = run();
    expect(status).toBe(1);
    expect(pushed).toContain("config:profile");
    expect(readdirSync(join(dir, "tmp"))).toEqual([]);
  });
});
