import assert from "node:assert/strict";
import { test } from "node:test";
import {
	evaluateAudit,
	flattenAuditAdvisories,
	npmAuditInvocation,
	runNpmAudit,
} from "./dependency-audit.mjs";

const emptyPolicy = { version: 1, acceptedHighAdvisories: [] };
const advisory = ({
	source = 1106913,
	name = "lodash",
	severity = "high",
	range = "<4.17.21",
	url = "https://github.com/advisories/GHSA-35jh-r3h4-6jhm",
	title = "fixture advisory",
} = {}) => ({
	source,
	name,
	dependency: name,
	title,
	url,
	severity,
	range,
});
const vulnerability = ({
	name,
	isDirect = false,
	via = [],
	effects = [],
	nodes = [`node_modules/${name}`],
	severity = "high",
	range = "<4.17.21",
}) => ({ name, severity, isDirect, via, effects, range, nodes, fixAvailable: false });
const auditOf = (vulnerabilities) => ({ auditReportVersion: 2, vulnerabilities });
const acceptedEntry = (finding, overrides = {}) => ({
	id: 1106913,
	module: "lodash",
	reason: "fixture acceptance",
	revisitWhen: "fixture dependency changes",
	findings: [finding],
	...overrides,
});

test("passes a clean audit and reports moderate findings without gating them", () => {
	assert.deepEqual(evaluateAudit(auditOf({}), emptyPolicy), {
		errors: [],
		counts: { critical: 0, high: 0, moderate: 0, low: 0, info: 0 },
		acceptedHighCount: 0,
		acceptedHigh: [],
	});

	const moderate = evaluateAudit(
		auditOf({
			glob: vulnerability({
				name: "glob",
				severity: "moderate",
				via: [advisory({ source: 1251594, name: "glob", severity: "moderate", range: "<=14.0.5" })],
			}),
		}),
		emptyPolicy,
	);
	assert.deepEqual(moderate.errors, []);
	assert.equal(moderate.counts.moderate, 1);
});

test("fails an unaccepted high advisory and never accepts a critical advisory", () => {
	const highAudit = auditOf({
		lodash: vulnerability({ name: "lodash", isDirect: true, via: [advisory()] }),
	});
	assert.match(evaluateAudit(highAudit, emptyPolicy).errors.join("\n"), /unaccepted high advisory: GHSA-35jh-r3h4-6jhm \(1106913, lodash\)/);

	const critical = evaluateAudit(
		auditOf({
			lodash: vulnerability({
				name: "lodash",
				isDirect: true,
				severity: "critical",
				via: [advisory({ severity: "critical" })],
			}),
		}),
		{
			version: 1,
			acceptedHighAdvisories: [acceptedEntry({
				range: "<4.17.21",
				dev: false,
				versions: ["4.17.20"],
				nodes: ["node_modules/lodash"],
				paths: ["lodash"],
			})],
		},
	);
	assert.match(critical.errors.join("\n"), /critical advisory is never accepted/);
});

test("accepts a high advisory only when the exact npm dependency shape matches", () => {
	const audit = auditOf({
		lodash: vulnerability({ name: "lodash", isDirect: true, via: [advisory()] }),
	});
	const lock = { packages: { "node_modules/lodash": { version: "4.17.20" } } };
	const exact = {
		range: "<4.17.21",
		dev: false,
		versions: ["4.17.20"],
		nodes: ["node_modules/lodash"],
		paths: ["lodash"],
	};
	const result = evaluateAudit(audit, {
		version: 1,
		acceptedHighAdvisories: [acceptedEntry(exact)],
	}, lock);
	assert.deepEqual(result.errors, []);
	assert.equal(result.acceptedHighCount, 1);

	for (const changed of [
		{ ...exact, range: "<4.17.22" },
		{ ...exact, dev: true },
		{ ...exact, versions: ["4.17.21"] },
		{ ...exact, nodes: ["node_modules/other/node_modules/lodash"] },
		{ ...exact, paths: ["other > lodash"] },
	]) {
		const mismatch = evaluateAudit(audit, {
			version: 1,
			acceptedHighAdvisories: [acceptedEntry(changed)],
		}, lock);
		assert.match(mismatch.errors.join("\n"), /changed dependency shape/);
	}
});

test("derives transitive dependency paths from npm effects", () => {
	const audit = auditOf({
		ellipsize: vulnerability({
			name: "ellipsize",
			isDirect: true,
			severity: "moderate",
			via: ["tape"],
			nodes: ["node_modules/ellipsize"],
		}),
		tape: vulnerability({
			name: "tape",
			severity: "moderate",
			via: ["glob"],
			effects: ["ellipsize"],
			nodes: ["node_modules/tape"],
		}),
		glob: vulnerability({
			name: "glob",
			via: [advisory({ source: 1251594, name: "glob", severity: "high", range: "<=14.0.5" })],
			effects: ["tape"],
			nodes: ["node_modules/glob"],
		}),
	});
	const flattened = flattenAuditAdvisories(audit);
	assert.equal(flattened.length, 1);
	assert.deepEqual(flattened[0].paths, ["ellipsize > tape > glob"]);

	const exact = {
		range: "<=14.0.5",
		dev: false,
		versions: ["7.2.3"],
		nodes: ["node_modules/glob"],
		paths: ["ellipsize > tape > glob"],
	};
	const lock = { packages: { "node_modules/glob": { version: "7.2.3" } } };
	const result = evaluateAudit(audit, {
		version: 1,
		acceptedHighAdvisories: [acceptedEntry(exact, { id: 1251594, module: "glob" })],
	}, lock);
	assert.deepEqual(result.errors, []);

	const changed = evaluateAudit(audit, {
		version: 1,
		acceptedHighAdvisories: [acceptedEntry(
			{ ...exact, paths: ["ellipsize > glob"] },
			{ id: 1251594, module: "glob" },
		)],
	}, lock);
	assert.match(changed.errors.join("\n"), /changed dependency shape/);
});

test("uses the lockfile dev flag conservatively", () => {
	const audit = auditOf({
		fixture: vulnerability({
			name: "fixture",
			isDirect: true,
			via: [advisory({ source: 42, name: "fixture" })],
		}),
	});
	const lock = { packages: { "node_modules/fixture": { dev: true, version: "1.2.3" } } };
	assert.equal(flattenAuditAdvisories(audit, lock)[0].dev, true);
	assert.deepEqual(flattenAuditAdvisories(audit, lock)[0].versions, ["1.2.3"]);
	assert.equal(flattenAuditAdvisories(audit, { packages: {} })[0].dev, false);
});

test("fails stale, malformed or duplicated policy acceptances", () => {
	const stale = evaluateAudit(auditOf({}), {
		version: 1,
		acceptedHighAdvisories: [acceptedEntry({
			range: "<4.17.21",
			dev: false,
			versions: ["4.17.20"],
			nodes: ["node_modules/lodash"],
			paths: ["lodash"],
		})],
	});
	assert.match(stale.errors.join("\n"), /stale accepted high advisory/);

	assert.deepEqual(evaluateAudit({}, { version: 1 }, undefined).errors, [
		"dependency audit policy must be version 1 with acceptedHighAdvisories",
	]);
	const duplicate = evaluateAudit(auditOf({}), {
		version: 1,
		acceptedHighAdvisories: [
			acceptedEntry({ range: "a", dev: false, versions: ["1"], nodes: ["n"], paths: ["p"] }),
			acceptedEntry({ range: "a", dev: false, versions: ["1"], nodes: ["n"], paths: ["p"] }),
		],
	});
	assert.match(duplicate.errors.join("\n"), /duplicates accepted advisory/);
});

test("runs npm through Node when npm_execpath is a JavaScript shim", () => {
	assert.deepEqual(npmAuditInvocation({}), { command: "npm", args: ["audit", "--json"] });
	assert.deepEqual(
		npmAuditInvocation({ npm_execpath: "C:\\npm\\npm-cli.js", npm_node_execpath: "C:\\node.exe" }),
		{ command: "C:\\node.exe", args: ["C:\\npm\\npm-cli.js", "audit", "--json"] },
	);
	assert.deepEqual(
		npmAuditInvocation({ npm_execpath: "/usr/bin/npm" }),
		{ command: "/usr/bin/npm", args: ["audit", "--json"] },
	);
});

test("parses npm audit JSON from a nonzero vulnerability exit", async () => {
	const auditJson = JSON.stringify(auditOf({}));
	const result = await runNpmAudit({
		env: {},
		exec(command, args) {
			assert.equal(command, "npm");
			assert.deepEqual(args, ["audit", "--json"]);
			const error = new Error("audit failed");
			error.stdout = auditJson;
			throw error;
		},
	});
	assert.deepEqual(result, auditOf({}));
});
