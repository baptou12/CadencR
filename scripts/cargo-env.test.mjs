import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test from "node:test";
import {
  CARGO_LAST_USED_FILE,
  createCargoEnv,
  defaultRustTestThreads,
  MACOS_DEPLOYMENT_TARGET,
  markCargoUse,
  pinnedRustChannel,
  rustTestThreads,
  rustToolchainMismatch,
  usesSccache,
} from "./cargo-env.mjs";

test("isolates Cargo artifacts and disables inherited incremental compilation", () => {
  const env = createCargoEnv(
    { CARGO_TARGET_DIR: "/repo/.shared-cargo-target/wt/old", CARGO_INCREMENTAL: "1" },
    { repoRoot: "/worktrees/feature" },
  );

  assert.equal(env.CARGO_TARGET_DIR, "/worktrees/feature/target");
  assert.equal(env.CARGO_INCREMENTAL, "0");
});

test("removes inherited sccache configuration and keeps incremental compilation disabled", () => {
  const env = createCargoEnv(
    {
      RUSTC_WRAPPER: "sccache",
      RUSTC_WORKSPACE_WRAPPER: "/opt/homebrew/bin/sccache",
      CARGO_INCREMENTAL: "1",
      SCCACHE_CACHE_SIZE: "4G",
    },
    { repoRoot: "/repo" },
  );

  assert.equal(env.RUSTC_WRAPPER, undefined);
  assert.equal(env.RUSTC_WORKSPACE_WRAPPER, undefined);
  assert.equal(env.CARGO_INCREMENTAL, "0");
  assert.equal(env.SCCACHE_CACHE_SIZE, undefined);
});

test("preserves other rustc wrappers with incremental compilation disabled", () => {
  const env = createCargoEnv(
    {
      RUSTC_WRAPPER: "/usr/local/bin/custom-wrapper",
      RUSTC_WORKSPACE_WRAPPER: "/usr/local/bin/custom-workspace-wrapper",
    },
    { repoRoot: "/repo" },
  );

  assert.equal(env.RUSTC_WRAPPER, "/usr/local/bin/custom-wrapper");
  assert.equal(env.RUSTC_WORKSPACE_WRAPPER, "/usr/local/bin/custom-workspace-wrapper");
  assert.equal(env.CARGO_INCREMENTAL, "0");
});

test("targets the app's minimum macOS on macOS only, unless the caller set one", () => {
  const root = { repoRoot: "/r" };
  assert.equal(
    createCargoEnv({}, { ...root, platform: "darwin" }).MACOSX_DEPLOYMENT_TARGET,
    MACOS_DEPLOYMENT_TARGET,
  );
  assert.equal(
    createCargoEnv({ MACOSX_DEPLOYMENT_TARGET: "14.0" }, { ...root, platform: "darwin" })
      .MACOSX_DEPLOYMENT_TARGET,
    "14.0",
  );
  assert.equal(
    "MACOSX_DEPLOYMENT_TARGET" in createCargoEnv({}, { ...root, platform: "linux" }),
    false,
  );
});

test("recognizes sccache by executable basename", () => {
  assert.equal(usesSccache("/opt/homebrew/bin/sccache"), true);
  assert.equal(usesSccache("sccache"), true);
  assert.equal(usesSccache("sccache.exe"), true);
  assert.equal(usesSccache("/tmp/not-sccache-wrapper"), false);
});

test("marks the target when the Cargo wrapper is used", () => {
  const root = mkdtempSync(join(tmpdir(), "cadencr-cargo-env-"));
  const target = join(root, "target");

  try {
    markCargoUse(target);
    assert.equal(readFileSync(join(target, CARGO_LAST_USED_FILE), "utf8"), "");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the Rust test thread default keeps every CPU while idle, half of them under load", () => {
  const threads = (cpus, load) => defaultRustTestThreads({ cpus, load });
  assert.equal(threads(14, 0.5), 13, "an idle 14-core Mac");
  assert.equal(threads(14, 4), 10, "only the idle CPUs");
  assert.equal(threads(14, 40), 7, "a loaded machine keeps half");
  assert.equal(threads(4, 3.5), 4, "a 4-CPU CI runner keeps libtest's default");
  assert.equal(threads(6, 6), 4, "at least four");
  assert.equal(threads(2, 1), 2, "never more than the CPUs");
});

test("RUST_TEST_THREADS from the user wins over the machine default", () => {
  const machine = { cpus: 14, load: 40 };
  assert.equal(createCargoEnv({}, { repoRoot: "/r", machine }).RUST_TEST_THREADS, "7");
  assert.equal(
    createCargoEnv({ RUST_TEST_THREADS: "12" }, { repoRoot: "/r", machine }).RUST_TEST_THREADS,
    "12",
  );
});

test("rustTestThreads says where the value comes from", () => {
  assert.deepEqual(rustTestThreads({ RUST_TEST_THREADS: "3" }), {
    value: "3",
    source: "RUST_TEST_THREADS",
  });
  assert.deepEqual(rustTestThreads({}, { cpus: 4, load: 0 }), {
    value: "4",
    source: "machine default",
  });
});

test("reads the channel rust-toolchain.toml pins", () => {
  assert.equal(pinnedRustChannel('[toolchain]\nchannel = "1.96.0"\n'), "1.96.0");
  assert.equal(pinnedRustChannel('[toolchain]\ncomponents = ["clippy"]\n'), null);
  const repoToml = readFileSync(new URL("../rust-toolchain.toml", import.meta.url), "utf8");
  assert.match(pinnedRustChannel(repoToml), /^\d+\.\d+\.\d+$/);
});

test("accepts the pinned rustc and names both versions otherwise", () => {
  assert.equal(rustToolchainMismatch("1.96.0", "rustc 1.96.0 (17067e9ac 2026-08-04)\n"), null);
  assert.equal(rustToolchainMismatch("1.96", "rustc 1.96.2 (abc 2026-09-01)\n"), null);
  assert.equal(rustToolchainMismatch("stable", "rustc 1.100.1 (Homebrew)\n"), null);

  const homebrew = rustToolchainMismatch(
    "1.96.0",
    "rustc 1.100.1 (20ddd0171 2026-11-25) (Homebrew)\n",
  );
  assert.match(homebrew, /needs Rust 1\.96\.0/);
  assert.match(homebrew, /rustc is 1\.100\.1/);
  assert.match(homebrew, /rustup toolchain install/);
  assert.notEqual(rustToolchainMismatch("1.96", "rustc 1.960.0 (abc)\n"), null);
  assert.match(
    rustToolchainMismatch("1.96.0", "spawnSync rustc ENOENT"),
    /unusable \(spawnSync rustc ENOENT\)/,
  );
});

function runClippyWith(rustcVersion) {
  const bin = mkdtempSync(join(tmpdir(), "cadencr-fake-rust-"));
  const marker = join(bin, "cargo-ran");
  writeFileSync(join(bin, "rustc"), `#!/bin/sh\necho "rustc ${rustcVersion} (fake)"\n`);
  writeFileSync(join(bin, "cargo"), `#!/bin/sh\ntouch "${marker}"\n`);
  chmodSync(join(bin, "rustc"), 0o755);
  chmodSync(join(bin, "cargo"), 0o755);
  const script = new URL("./cargo-env.mjs", import.meta.url).pathname;
  try {
    const run = spawnSync(process.execPath, [script, "cargo", "clippy"], {
      env: { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}` },
      encoding: "utf8",
    });
    return { status: run.status, stderr: run.stderr, cargoRan: existsSync(marker) };
  } finally {
    rmSync(bin, { recursive: true, force: true });
  }
}

test("cargo clippy stops before running under a rustc other than the pinned one", () => {
  const run = runClippyWith("1.0.0");
  assert.equal(run.status, 1);
  assert.equal(run.cargoRan, false);
  assert.match(run.stderr, /rustc is 1\.0\.0/);
});

test("cargo clippy runs as before under the pinned rustc", () => {
  const channel = pinnedRustChannel(
    readFileSync(new URL("../rust-toolchain.toml", import.meta.url), "utf8"),
  );
  const run = runClippyWith(channel);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.cargoRan, true);
});
