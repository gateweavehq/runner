// Tests for the runner's one-shot machine contract: node --test runner-cli.test.mjs

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { outputMode } from "./env.mjs";

const cli = fileURLToPath(new URL("./runner.mjs", import.meta.url));

async function withConfig(fn) {
	const dir = await mkdtemp(join(tmpdir(), "runner-cli-"));
	try {
		// Port 1 on loopback refuses fast, so a poll fails without the network.
		const config = join(dir, "config.mjs");
		await writeFile(config, `export default {
	track: { url: "http://127.0.0.1:1", keyEnv: "RUNNER_CLI_TEST_KEY" },
	workspace: "ws",
	stateDir: ${JSON.stringify(join(dir, "state"))},
	logDir: ${JSON.stringify(join(dir, "logs"))},
	pauseFile: ${JSON.stringify(join(dir, "PAUSE"))},
	worktreesDir: ${JSON.stringify(join(dir, "trees"))},
	slots: { dir: ${JSON.stringify(join(dir, "slots"))}, mode: "advise" },
	teams: { ENG: { repo: ${JSON.stringify(dir)}, label: "go", engine: { command: ["node", "{prompt}"] } } },
};
`);
		await fn(dir, config);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

function run(args, { noDna, key = "test-key" } = {}) {
	const env = { ...process.env, RUNNER_CLI_TEST_KEY: key };
	delete env.NO_DNA;
	if (noDna !== undefined) env.NO_DNA = noDna;
	return spawnSync(process.execPath, [cli, ...args], { env, encoding: "utf8", timeout: 30_000 });
}

test("outputMode: explicit flags win, NO_DNA defaults JSON, conflicting flags are a usage error", () => {
	assert.equal(outputMode([], {}).json, false);
	assert.equal(outputMode([], { NO_DNA: "1" }).json, true);
	assert.equal(outputMode([], { NO_DNA: "" }).json, false);
	assert.equal(outputMode(["--json"], {}).json, true);
	assert.equal(outputMode(["--no-json"], { NO_DNA: "1" }).json, false);
	assert.throws(() => outputMode(["--json", "--no-json"], {}), /--json/);
	assert.deepEqual(outputMode(["--once", "--json", "--dry-run"], {}).rest, ["--once", "--dry-run"]);
});

test("--once poll failure exits nonzero in human mode", async () => {
	await withConfig(async (dir, config) => {
		const result = run(["--config", config, "--once"]);
		assert.equal(result.status, 1, `stdout: ${result.stdout}\nstderr: ${result.stderr}`);
		assert.match(result.stdout, /poll failed/);
		assert.throws(() => JSON.parse(result.stdout));
	});
});

test("--once poll failure exits nonzero in machine mode and emits one terminal object", async () => {
	await withConfig(async (dir, config) => {
		for (const args of [
			["--config", config, "--once", "--json"],
			["--config", config, "--once"],
		]) {
			const noDna = args.includes("--json") ? undefined : "1";
			const result = run(args, { noDna });
			assert.equal(result.status, 1, `stdout: ${result.stdout}\nstderr: ${result.stderr}`);
			const lines = result.stdout.trim().split("\n");
			assert.equal(lines.length, 1, `stdout must be the one result object: ${result.stdout}`);
			const terminal = JSON.parse(lines[0]);
			assert.equal(terminal.ok, false);
			assert.equal(terminal.command, "poll");
			assert.equal(terminal.once, true);
			assert.equal(typeof terminal.error, "string");
		}
	});
});

test("--once under NO_DNA with --no-json keeps the human output", async () => {
	await withConfig(async (dir, config) => {
		const result = run(["--config", config, "--once", "--no-json"], { noDna: "1" });
		assert.equal(result.status, 1);
		assert.match(result.stdout, /poll failed/);
		assert.throws(() => JSON.parse(result.stdout));
	});
});

test("conflicting output flags are a usage error", async () => {
	await withConfig(async (dir, config) => {
		const result = run(["--config", config, "--once", "--json", "--no-json"]);
		assert.equal(result.status, 1);
		assert.match(`${result.stdout}${result.stderr}`, /use either --json or --no-json/);
	});
});

test("--inspect-work machine output is one JSON object with the same evidence as the text", async () => {
	await withConfig(async (dir, config) => {
		const machine = run(["--config", config, "--inspect-work", "ENG-7", "--json"]);
		assert.equal(machine.status, 0, `stdout: ${machine.stdout}\nstderr: ${machine.stderr}`);
		const evidence = JSON.parse(machine.stdout.trim());
		assert.equal(evidence.ok, true);
		assert.equal(evidence.command, "inspect-work");
		assert.equal(evidence.key, "ENG-7");
		assert.equal(evidence.found, false);

		const human = run(["--config", config, "--inspect-work", "ENG-7"]);
		assert.equal(human.status, 0);
		assert.match(human.stdout, /No local attempt for ENG-7/);
	});
});

test("pollOnce maps the terminal outcomes a script branches on", async () => {
	const { pollOnce } = await import("./runner.mjs");
	const base = {
		config: { pauseFile: "PAUSE", dailyLimit: 5 },
		async replayReports() {},
		async dailyCount() { return 0; },
		log: () => {},
	};
	const paused = { ...base, paused: () => true, async findWork() { throw new Error("must not look for work"); } };
	assert.equal((await pollOnce(paused)).outcome, "paused");

	const limited = { ...base, paused: () => false, async dailyCount() { return 5; }, async findWork() { throw new Error("must not look for work"); } };
	assert.equal((await pollOnce(limited)).outcome, "daily-limit");

	const idle = { ...base, paused: () => false, async findWork() { return null; } };
	assert.deepEqual(await pollOnce(idle), { outcome: "no-work", issue: null, run: null });

	const working = {
		...base,
		paused: () => false,
		async findWork() { return { detail: { key: "ENG-1" } }; },
		async run() { return { state: "completed", key: "ENG-1", prUrl: "https://github.com/acme/site/pull/1" }; },
	};
	assert.deepEqual(await pollOnce(working), {
		outcome: "work", issue: "ENG-1",
		run: { state: "completed", prUrl: "https://github.com/acme/site/pull/1" },
	});
});

test("SIGTERM ends the service loop between polls instead of waiting for the next one", { skip: process.platform === "win32" }, async () => {
	await withConfig(async (dir, config) => {
		// A long poll interval: without the handler the process would sleep through it.
		const text = await readFile(config, "utf8");
		await writeFile(config, text.replace(`workspace: "ws",`, `workspace: "ws",\n\tpollSeconds: 600,`));
		const env = { ...process.env, RUNNER_CLI_TEST_KEY: "test-key" };
		delete env.NO_DNA;
		const child = spawn(process.execPath, [cli, "--config", config], { env, stdio: ["ignore", "pipe", "pipe"] });
		let stdout = "";
		child.stdout.setEncoding("utf8");
		child.stdout.on("data", (chunk) => {
			stdout += chunk;
		});
		const exited = new Promise((resolveExit) => child.on("close", (code, signal) => resolveExit({ code, signal })));
		for (let i = 0; i < 200 && !/poll failed/.test(stdout); i++) await new Promise((r) => setTimeout(r, 50));
		assert.match(stdout, /poll failed/);
		const sent = Date.now();
		child.kill("SIGTERM");
		const { code, signal } = await exited;
		assert.equal(signal, null, "the runner handled the signal");
		assert.equal(code, 143);
		assert.ok(Date.now() - sent < 10_000);
		assert.match(stdout, /SIGTERM: stopping/);
		assert.match(stdout, /runner stopped/);
	});
});
