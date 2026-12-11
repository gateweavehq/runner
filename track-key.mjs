// Resolves the runner's own Track key without putting it in a lasting shell variable.
// The environment still wins for existing setups and CI; otherwise Windows reads the
// per-user DPAPI file written by store-track-key.mjs, and an interactive
// terminal can type the key without echo.
import { execFile, spawnSync } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { noDna } from "./env.mjs";

const execFileAsync = promisify(execFile);
const KEY_ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function trackKeyStoreName(keyEnv) {
	if (typeof keyEnv !== "string" || !KEY_ENV_NAME.test(keyEnv)) {
		throw new Error("track.keyEnv must name an environment variable");
	}
	return keyEnv.toLowerCase().replaceAll("_", "-");
}

function keyStoreFile(storeName, homeDir) {
	if (typeof storeName !== "string" || !/^[a-z0-9-]+$/.test(storeName)) {
		throw new Error("invalid Track key store name");
	}
	return join(homeDir, ".gateweave-secrets", `${storeName}.dpapi`);
}

/** Reads a key sealed for the current Windows user. Returns undefined when it cannot be read. */
export async function readWindowsStoreKey({
	storeName,
	homeDir = homedir(),
	execFileImpl = execFileAsync,
} = {}) {
	const file = keyStoreFile(storeName, homeDir);
	const script = [
		"$ErrorActionPreference='Stop'",
		"Add-Type -AssemblyName System.Security",
		"$bytes=[IO.File]::ReadAllBytes($env:GATEWEAVE_RUNNER_DPAPI_FILE)",
		"$plain=[Security.Cryptography.ProtectedData]::Unprotect($bytes,$null,'CurrentUser')",
		"[Console]::Out.Write([Text.Encoding]::UTF8.GetString($plain))",
	].join("; ");
	try {
		const { stdout } = await execFileImpl("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
			env: { ...process.env, GATEWEAVE_RUNNER_DPAPI_FILE: file },
			windowsHide: true,
			timeout: 10_000,
			maxBuffer: 64 * 1024,
		});
		const key = String(stdout).trim();
		return key || undefined;
	} catch {
		return undefined;
	}
}

/** Stores a key for the current Windows user, passing only the path in the child environment. */
export async function writeWindowsStoreKey({ storeName, key, homeDir = homedir() }) {
	if (!key?.trim()) throw new Error("empty Track key");
	const file = keyStoreFile(storeName, homeDir);
	await mkdir(dirname(file), { recursive: true });
	const script = [
		"$ErrorActionPreference='Stop'",
		"Add-Type -AssemblyName System.Security",
		"$s=[Console]::In.ReadToEnd().Trim()",
		"$bytes=[Text.Encoding]::UTF8.GetBytes($s)",
		"$protected=[Security.Cryptography.ProtectedData]::Protect($bytes,$null,'CurrentUser')",
		"[IO.File]::WriteAllBytes($env:GATEWEAVE_RUNNER_DPAPI_FILE,$protected)",
	].join("; ");
	const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
		env: { ...process.env, GATEWEAVE_RUNNER_DPAPI_FILE: file },
		input: key,
		encoding: "utf8",
		windowsHide: true,
		timeout: 10_000,
	});
	if (result.status !== 0) throw new Error("could not store the Track key in the current user's protected store");
}

/** Reads one secret line from a terminal without echoing it. Never writes the value anywhere. */
export function promptSecret({ input = process.stdin, output = process.stderr, label = "Track key", env = process.env } = {}) {
	if (noDna(env)) {
		return Promise.reject(new Error("NO_DNA is set: a non-human operator cannot type the Track key. Give it in its environment variable, or on Windows in the per-user store (a human runs store-track-key.mjs)"));
	}
	if (!input.isTTY || typeof input.setRawMode !== "function") {
		return Promise.reject(new Error("the Track key needs its environment variable, its per-user store, or an interactive terminal"));
	}
	output.write(`${label} (input hidden): `);
	return new Promise((resolvePromise, rejectPromise) => {
		const bytes = [];
		let done = false;
		const finish = (error, value) => {
			if (done) return;
			done = true;
			input.off("data", receive);
			try {
				input.setRawMode(false);
				input.pause();
			} catch {
				// Restoring the terminal is best-effort; the process is about to leave startup either way.
			}
			output.write("\n");
			if (error) rejectPromise(error);
			else resolvePromise(value);
		};
		const receive = (chunk) => {
			for (const byte of Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))) {
				if (byte === 3) {
					finish(new Error("Track key entry interrupted"));
					return;
				}
				if (byte === 10 || byte === 13) {
					const value = Buffer.concat(bytes).toString("utf8").trim();
					finish(value ? undefined : new Error("empty Track key"), value || undefined);
					return;
				}
				if (byte === 8 || byte === 127) bytes.pop();
				else bytes.push(Buffer.from([byte]));
			}
		};
		input.on("data", receive);
		input.setRawMode(true);
		input.resume();
	});
}

/**
 * Resolves the key in safest-first order after the explicit environment override: existing
 * environment, per-user store on Windows, then hidden interactive entry. Injected store and
 * prompt functions make the order testable without a real key.
 */
export async function resolveTrackKey({
	keyEnv,
	env = process.env,
	platform = process.platform,
	readStore = readWindowsStoreKey,
	prompt = promptSecret,
	homeDir,
} = {}) {
	const fromEnvironment = env[keyEnv];
	if (typeof fromEnvironment === "string" && fromEnvironment.trim()) return fromEnvironment.trim();
	if (platform === "win32" && typeof keyEnv === "string" && KEY_ENV_NAME.test(keyEnv)) {
		const stored = await readStore({ storeName: trackKeyStoreName(keyEnv), homeDir });
		if (stored?.trim()) return stored.trim();
	}
	try {
		const entered = await prompt({ label: `${keyEnv} (the agent member's Track key)` });
		if (entered?.trim()) return entered.trim();
	} catch (error) {
		throw new Error(
			`the agent member's Track key is not available: set ${keyEnv} for this runner process, store it in the per-user secret store, or run from an interactive terminal (${error.message})`,
		);
	}
	throw new Error(`the agent member's Track key is not available: set ${keyEnv}, store it for this user, or enter it at the prompt`);
}
