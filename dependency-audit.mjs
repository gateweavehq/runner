import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const severityOrder = ["critical", "high", "moderate", "low", "info"];

function keyOf(id, module) {
	return `${id}:${module}`;
}

function sortedStrings(values, label) {
	if (
		!Array.isArray(values) ||
		values.length === 0 ||
		values.some((value) => typeof value !== "string" || value.length === 0)
	) {
		throw new Error(`${label} must be a non-empty string array`);
	}
	return [...new Set(values)].sort();
}

function normalizeFindings(findings, label) {
	if (!Array.isArray(findings) || findings.length === 0)
		throw new Error(`${label} must have findings`);
	return findings
		.map((finding, index) => {
			if (!finding || typeof finding !== "object")
				throw new Error(`${label} finding ${index + 1} must be an object`);
			if (typeof finding.range !== "string" || finding.range.length === 0)
				throw new Error(`${label} finding ${index + 1} needs a range`);
			if (typeof finding.dev !== "boolean")
				throw new Error(`${label} finding ${index + 1} needs a boolean dev flag`);
			return {
				range: finding.range,
				dev: finding.dev,
				versions: sortedStrings(finding.versions, `${label} finding ${index + 1} versions`),
				nodes: sortedStrings(finding.nodes, `${label} finding ${index + 1} nodes`),
				paths: sortedStrings(finding.paths, `${label} finding ${index + 1} paths`),
			};
		})
		.sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));
}

export function validatePolicy(policy) {
	const errors = [];
	if (
		!policy ||
		typeof policy !== "object" ||
		policy.version !== 1 ||
		!Array.isArray(policy.acceptedHighAdvisories)
	) {
		return ["dependency audit policy must be version 1 with acceptedHighAdvisories"];
	}
	const seen = new Set();
	for (const [index, entry] of policy.acceptedHighAdvisories.entries()) {
		const label = `policy entry ${index + 1}`;
		if (!entry || typeof entry !== "object") {
			errors.push(`${label} must be an object`);
			continue;
		}
		if (
			!Number.isSafeInteger(entry.id) ||
			typeof entry.module !== "string" ||
			entry.module.length === 0
		) {
			errors.push(`${label} needs a numeric advisory id and module`);
			continue;
		}
		const key = keyOf(entry.id, entry.module);
		if (seen.has(key)) errors.push(`${label} duplicates accepted advisory ${key}`);
		seen.add(key);
		for (const field of ["reason", "revisitWhen"]) {
			if (typeof entry[field] !== "string" || entry[field].length === 0)
				errors.push(`${label} needs ${field}`);
		}
		try {
			normalizeFindings(entry.findings, label);
		} catch (error) {
			errors.push(error.message);
		}
	}
	return errors;
}

function advisoryLabel(advisory) {
	const ghsa =
		typeof advisory.url === "string" ? advisory.url.split("/").pop() : "unknown advisory";
	return `${ghsa} (${advisory.id}, ${advisory.module})`;
}

function shapeSummary(shape) {
	return shape
		.map(
			(finding) =>
				`${finding.range} ${finding.dev ? "dev" : "runtime"} ` +
				`versions [${finding.versions.join(", ")}] nodes [${finding.nodes.join(", ")}] ` +
				`paths [${finding.paths.join(", ")}]`,
		)
		.join("; ");
}

function dependencyPaths(vulnerability, vulnerabilitiesByName) {
	const results = new Set();
	const visit = (name, suffix, visiting) => {
		const entry = vulnerabilitiesByName.get(name);
		if (!entry) {
			results.add(["<unresolved>", name, ...suffix].join(" > "));
			return;
		}
		if (entry.isDirect === true) {
			results.add([name, ...suffix].join(" > "));
			return;
		}
		const effects = Array.isArray(entry.effects)
			? [...new Set(entry.effects.filter((effect) => typeof effect === "string" && effect.length > 0))].sort()
			: [];
		if (effects.length === 0) {
			results.add(["<unresolved>", name, ...suffix].join(" > "));
			return;
		}
		for (const effect of effects) {
			if (visiting.has(effect)) {
				results.add(["<cycle>", effect, name, ...suffix].join(" > "));
				continue;
			}
			visit(effect, [name, ...suffix], new Set([...visiting, effect]));
		}
	};
	visit(vulnerability.name, [], new Set([vulnerability.name]));
	return [...results].sort();
}

function lockShapeOf(vulnerability, lock) {
	const nodes = Array.isArray(vulnerability.nodes) ? vulnerability.nodes : [];
	const packages = lock?.packages;
	const entries = nodes.map((node) =>
		typeof node === "string" && packages && typeof packages === "object" ? packages[node] : undefined,
	);
	return {
		dev:
			nodes.length > 0 &&
			entries.every((entry) => entry && typeof entry === "object" && entry.dev === true),
		versions: [
			...new Set(
				entries.map((entry) =>
					entry && typeof entry === "object" && typeof entry.version === "string"
						? entry.version
						: "unknown",
				),
			),
		].sort(),
	};
}

export function flattenAuditAdvisories(audit, lock) {
	const vulnerabilities = Object.values(audit?.vulnerabilities ?? {}).filter(
		(vulnerability) =>
			vulnerability &&
			typeof vulnerability === "object" &&
			typeof vulnerability.name === "string" &&
			vulnerability.name.length > 0,
	);
	const vulnerabilitiesByName = new Map(
		vulnerabilities.map((vulnerability) => [vulnerability.name, vulnerability]),
	);
	const advisories = [];
	for (const vulnerability of vulnerabilities) {
		const via = Array.isArray(vulnerability.via) ? vulnerability.via : [];
		for (const advisory of via.filter((item) => item && typeof item === "object")) {
			if (!Number.isSafeInteger(advisory.source))
				throw new Error(`npm audit advisory for ${vulnerability.name} has no numeric source`);
			if (typeof advisory.severity !== "string" || !severityOrder.includes(advisory.severity))
				throw new Error(`npm audit advisory ${advisory.source} has no known severity`);
			if (typeof advisory.name !== "string" || advisory.name.length === 0)
				throw new Error(`npm audit advisory ${advisory.source} has no module name`);
			advisories.push({
				id: advisory.source,
				module: advisory.name,
				title: typeof advisory.title === "string" ? advisory.title : "",
				url: typeof advisory.url === "string" ? advisory.url : "",
				severity: advisory.severity,
				range:
					typeof advisory.range === "string" && advisory.range.length > 0
						? advisory.range
						: typeof vulnerability.range === "string"
							? vulnerability.range
							: "",
				...lockShapeOf(vulnerability, lock),
				nodes: sortedStrings(vulnerability.nodes ?? [], `audit advisory ${advisory.source} nodes`),
				paths: dependencyPaths(vulnerability, vulnerabilitiesByName),
			});
		}
	}
	return advisories;
}

export function evaluateAudit(audit, policy, lock) {
	const errors = validatePolicy(policy);
	const advisories = flattenAuditAdvisories(audit, lock);
	const counts = Object.fromEntries(severityOrder.map((severity) => [severity, 0]));
	for (const advisory of advisories) counts[advisory.severity] += 1;

	for (const advisory of advisories.filter((item) => item.severity === "critical")) {
		errors.push(`critical advisory is never accepted: ${advisoryLabel(advisory)}`);
	}

	const accepted = new Map();
	if (Array.isArray(policy?.acceptedHighAdvisories)) {
		for (const entry of policy.acceptedHighAdvisories) {
			if (Number.isSafeInteger(entry?.id) && typeof entry?.module === "string")
				accepted.set(keyOf(entry.id, entry.module), entry);
		}
	}

	const consumed = new Set();
	const acceptedHigh = [];
	for (const advisory of advisories.filter((item) => item.severity === "high")) {
		const key = keyOf(advisory.id, advisory.module);
		const entry = accepted.get(key);
		if (!entry) {
			errors.push(`unaccepted high advisory: ${advisoryLabel(advisory)}`);
			continue;
		}
		consumed.add(key);
		let actualShape;
		let expectedShape;
		try {
			actualShape = normalizeFindings(
				[
					{
						range: advisory.range,
						dev: advisory.dev,
						versions: advisory.versions,
						nodes: advisory.nodes,
						paths: advisory.paths,
					},
				],
				`audit advisory ${key}`,
			);
			expectedShape = normalizeFindings(entry.findings, `policy entry ${key}`);
		} catch (error) {
			errors.push(error.message);
			continue;
		}
		if (JSON.stringify(actualShape) !== JSON.stringify(expectedShape)) {
			errors.push(
				`accepted high advisory changed dependency shape: ${advisoryLabel(advisory)}\n` +
					`  expected: ${shapeSummary(expectedShape)}\n` +
					`  actual:   ${shapeSummary(actualShape)}`,
			);
		} else {
			acceptedHigh.push(advisoryLabel(advisory));
		}
	}

	for (const key of accepted.keys()) {
		if (!consumed.has(key)) errors.push(`stale accepted high advisory in policy: ${key}`);
	}

	return { errors, counts, acceptedHighCount: acceptedHigh.length, acceptedHigh };
}

export function npmAuditInvocation(env = process.env) {
	const manager = env.npm_execpath;
	if (!manager) return { command: "npm", args: ["audit", "--json"] };
	if (/\.(cjs|mjs|js)$/i.test(manager)) {
		return {
			command: env.npm_node_execpath || process.execPath,
			args: [manager, "audit", "--json"],
		};
	}
	return { command: manager, args: ["audit", "--json"] };
}

export async function runNpmAudit({ cwd = process.cwd(), exec = execFileAsync, env = process.env } = {}) {
	const options = { cwd, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 };
	const invocation = npmAuditInvocation(env);
	try {
		const { stdout } = await exec(invocation.command, invocation.args, options);
		return JSON.parse(stdout);
	} catch (error) {
		if (typeof error.stdout === "string" && error.stdout.trim().startsWith("{"))
			return JSON.parse(error.stdout);
		throw new Error(`npm audit did not produce JSON: ${error.message}`);
	}
}

export async function readPackageLock(cwd = process.cwd()) {
	return JSON.parse(await readFile(join(cwd, "package-lock.json"), "utf8"));
}

export async function checkDependencyAudit({ cwd = process.cwd(), policyPath, exec } = {}) {
	const policyUrl = policyPath ?? new URL("./dependency-audit-policy.json", import.meta.url);
	const policy = JSON.parse(await readFile(policyUrl, "utf8"));
	const audit = await runNpmAudit({ cwd, exec });
	return evaluateAudit(audit, policy, await readPackageLock(cwd));
}

async function main() {
	const result = await checkDependencyAudit();
	if (result.errors.length > 0) {
		for (const error of result.errors) console.error(`dependency audit error: ${error}`);
		process.exitCode = 1;
		return;
	}
	console.log(
		`Dependency audit passed: ${result.counts.critical} critical; ` +
			`${result.acceptedHighCount} high advisories match the exact accepted policy; ` +
			`${result.counts.moderate} moderate and ${result.counts.low} low advisories are reported but not gated.`,
	);
	for (const advisory of result.acceptedHigh) console.log(`accepted high: ${advisory}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	main().catch((error) => {
		console.error(error.message);
		process.exitCode = 1;
	});
}
