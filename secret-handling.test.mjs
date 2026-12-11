import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { startContainerRelay } from "./model-relay.mjs";
import { promptSecret, resolveTrackKey, trackKeyStoreName, writeWindowsStoreKey } from "./track-key.mjs";

test("the runner key environment variable still wins", async () => {
	const key = await resolveTrackKey({
		keyEnv: "RUNNER_KEY",
		env: { RUNNER_KEY: "from-environment" },
		platform: "linux",
		readStore: () => assert.fail("the store must not be read"),
		prompt: () => assert.fail("the prompt must not be read"),
	});
	assert.equal(key, "from-environment");
});

test("the runner key comes from the per-user store before the prompt", async () => {
	const calls = [];
	const key = await resolveTrackKey({
		keyEnv: "GATEWEAVE_TRACK_RUNNER_KEY",
		env: {},
		platform: "win32",
		homeDir: "home-fixture",
		readStore: (input) => {
			calls.push(input);
			return "from-store";
		},
		prompt: () => assert.fail("the prompt must not be read"),
	});
	assert.equal(key, "from-store");
	assert.deepEqual(calls, [{ storeName: "gateweave-track-runner-key", homeDir: "home-fixture" }]);
	assert.equal(trackKeyStoreName("GATEWEAVE_TRACK_RUNNER_KEY"), "gateweave-track-runner-key");
});

test("Windows falls back for legacy custom key variable names", async () => {
	const lowerCase = await resolveTrackKey({
		keyEnv: "runner_key",
		env: {},
		platform: "win32",
		readStore: ({ storeName }) => {
			assert.equal(storeName, "runner-key");
			return "from-store";
		},
		prompt: () => assert.fail("the prompt must not be read"),
	});
	assert.equal(lowerCase, "from-store");
	const promptOnly = await resolveTrackKey({
		keyEnv: "runner-key",
		env: {},
		platform: "win32",
		readStore: () => assert.fail("the store cannot represent this name"),
		prompt: () => "from-prompt",
	});
	assert.equal(promptOnly, "from-prompt");
});

test("the Windows user store round-trips an encrypted fixture with spaces in the path", {
	skip: process.platform !== "win32",
}, async (t) => {
	const tempRoot = resolve(tmpdir());
	const homeDir = resolve(await mkdtemp(join(tempRoot, "runner DPAPI test ")));
	assert.equal(dirname(homeDir), tempRoot);
	t.after(() => rm(homeDir, { recursive: true, force: true }));
	const keyEnv = "fixture_runner_key";
	const storeName = trackKeyStoreName(keyEnv);
	const key = `dpapi-fixture-${randomUUID()}`;
	await writeWindowsStoreKey({ storeName, key, homeDir });
	const sealed = await readFile(join(homeDir, ".gateweave-secrets", `${storeName}.dpapi`));
	assert.ok(sealed.length > 0);
	assert.equal(sealed.includes(key), false);
	const opened = await resolveTrackKey({
		keyEnv,
		env: {},
		homeDir,
		prompt: () => assert.fail("the stored fixture should be readable"),
	});
	assert.ok(opened === key, "the decrypted fixture matches the input");
});

test("the runner key prompt is the fallback and its value is never in errors", async () => {
	const key = await resolveTrackKey({
		keyEnv: "RUNNER_KEY",
		env: {},
		platform: "linux",
		prompt: async ({ label }) => {
			assert.match(label, /RUNNER_KEY/);
			return "typed-secret";
		},
	});
	assert.equal(key, "typed-secret");
	await assert.rejects(
		resolveTrackKey({
			keyEnv: "RUNNER_KEY",
			env: {},
			platform: "linux",
			prompt: async () => {
				throw new Error("no terminal");
			},
		}),
		(error) => {
			assert.match(error.message, /RUNNER_KEY/);
			assert.doesNotMatch(error.message, /typed-secret/);
			return true;
		},
	);
});

test("the relay token reaches Docker by environment, never by a command-line value", async (t) => {
	const tmp = await mkdtemp(join(tmpdir(), "runner-relay-secret-"));
	t.after(async () => {
		// Windows reports the fake Docker child's directory as busy briefly after the child is killed.
		for (let attempt = 0; attempt < 10; attempt++) {
			try {
				await rm(tmp, { recursive: true, force: true });
				return;
			} catch (error) {
				if (attempt === 9) throw error;
				await new Promise((resolve) => setTimeout(resolve, 100));
			}
		}
	});
	const fakeDocker = join(tmp, "fake-docker.cjs");
	await writeFile(fakeDocker, 'console.log(JSON.stringify({type:"ready"})); setInterval(() => {}, 1000);\n');
	const calls = [];
	const docker = {
		argv: [process.execPath, fakeDocker],
		env: { SAFE_BASE: "1" },
		async call(args, options) {
			calls.push({ args, env: options?.env });
			if (args[0] === "image") {
				return { stdout: `sha256:${"a".repeat(64)} no-volumes`, stderr: "" };
			}
			return { stdout: "", stderr: "" };
		},
	};
	let relay;
	try {
		relay = await startContainerRelay({
			docker,
			cwd: tmp,
			root: tmp,
			name: "fixture",
			user: "1000:1000",
			model: {
				name: "fixture-model",
				apiKey: "provider-key",
				maxRequests: 1,
				fetchImpl: () => assert.fail("no upstream request is made"),
			},
			log: () => {},
		});
		const create = calls.find((call) => call.args[0] === "create");
		assert.ok(create, "the relay container was created");
		const token = create.env.RUNNER_MODEL_TOKEN;
		assert.match(token, /^[0-9a-f]{64}$/);
		assert.equal(create.env.SAFE_BASE, "1");
		assert.equal(create.args.includes(`RUNNER_MODEL_TOKEN=${token}`), false);
		assert.equal(create.args.join("\0").includes(token), false);
		const nameIndex = create.args.indexOf("RUNNER_MODEL_TOKEN");
		assert.equal(create.args[nameIndex - 1], "--env");
		assert.equal(relay.engineEnv.RUNNER_MODEL_TOKEN, token);
		assert.equal(relay.engineArgs.join("\0").includes(token), false);
		const engineNameIndex = relay.engineArgs.indexOf("RUNNER_MODEL_TOKEN");
		assert.equal(relay.engineArgs[engineNameIndex - 1], "--env");
	} finally {
		await relay?.close();
	}
});

function fakeTty() {
	const handlers = new Map();
	return {
		isTTY: true,
		setRawMode() {},
		resume() {},
		pause() {},
		on(name, fn) {
			handlers.set(name, fn);
		},
		off(name) {
			handlers.delete(name);
		},
		send(text) {
			handlers.get("data")?.(Buffer.from(text));
		},
	};
}

function fakeOutput() {
	const written = [];
	return { written, write: (text) => written.push(text) };
}

test("promptSecret under NO_DNA refuses on a terminal and writes nothing", async () => {
	const input = fakeTty();
	const output = fakeOutput();
	const pending = promptSecret({ input, output, env: { NO_DNA: "1" } });
	input.send("typed\n"); // were it to prompt anyway, this settles it instead of hanging
	await assert.rejects(
		pending,
		(error) => /non-human operator/.test(error.message) && /environment variable/.test(error.message) && /store-track-key\.mjs/.test(error.message),
	);
	assert.deepEqual(output.written, []);
});

test("promptSecret without NO_DNA, or with it empty, still prompts", async () => {
	for (const env of [{}, { NO_DNA: "" }]) {
		const input = fakeTty();
		const output = fakeOutput();
		const pending = promptSecret({ input, output, env });
		assert.match(output.written[0], /Track key \(input hidden\)/);
		input.send("secret-value\n");
		assert.equal(await pending, "secret-value");
	}
});
