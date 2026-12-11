import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("./slots-cli.mjs", import.meta.url));

function run(args, noDnaValue) {
	const env = { ...process.env };
	delete env.NO_DNA;
	if (noDnaValue !== undefined) env.NO_DNA = noDnaValue;
	return spawnSync(process.execPath, [cli, ...args], { env, encoding: "utf8", timeout: 30_000 });
}

async function withDir(fn) {
	const dir = await mkdtemp(join(tmpdir(), "slots-cli-"));
	try {
		await fn(dir);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

test("status under NO_DNA prints valid JSON", async () => {
	await withDir(async (dir) => {
		const result = run(["status", "--dir", dir], "1");
		assert.equal(result.status, 0);
		assert.equal(typeof JSON.parse(result.stdout).mode, "string");
	});
});

test("status under NO_DNA with --no-json prints the text form", async () => {
	await withDir(async (dir) => {
		const result = run(["status", "--no-json", "--dir", dir], "1");
		assert.equal(result.status, 0);
		assert.match(result.stdout, /^mode: /);
		assert.throws(() => JSON.parse(result.stdout));
	});
});

test("status without NO_DNA, or with it empty, keeps the text form; --json still works", async () => {
	await withDir(async (dir) => {
		for (const value of [undefined, ""]) {
			const result = run(["status", "--dir", dir], value);
			assert.equal(result.status, 0);
			assert.match(result.stdout, /^mode: /);
		}
		assert.equal(typeof JSON.parse(run(["status", "--json", "--dir", dir]).stdout).mode, "string");
	});
});

test("report under NO_DNA prints JSON, and text with --no-json", async () => {
	await withDir(async (dir) => {
		assert.doesNotThrow(() => JSON.parse(run(["report", "--dir", dir], "1").stdout));
		assert.throws(() => JSON.parse(run(["report", "--no-json", "--dir", dir], "1").stdout));
	});
});

test("an error under NO_DNA is one JSON line on stderr with the old exit code", () => {
	const plain = run(["nonsense"]);
	assert.equal(plain.status, 2);
	assert.match(plain.stderr, /^usage: /);
	const result = run(["nonsense"], "1");
	assert.equal(result.status, 2);
	const lines = result.stderr.trim().split("\n");
	assert.equal(lines.length, 1);
	const parsed = JSON.parse(lines[0]);
	assert.equal(parsed.ok, false);
	assert.match(parsed.error, /^usage: /);
});
