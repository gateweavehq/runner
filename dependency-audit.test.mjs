import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  evaluateAudit,
  npmAuditInvocation,
  runNpmAudit,
  validatePolicy,
} from "./dependency-audit.mjs";

const emptyPolicy = () => ({ version: 1, acceptedHighAdvisories: [] });
const auditMetadata = (vulnerabilities) => {
  const counts = {
    info: 0,
    low: 0,
    moderate: 0,
    high: 0,
    critical: 0,
    total: 0,
  };
  for (const vulnerability of Object.values(vulnerabilities)) {
    counts[vulnerability.severity] += 1;
    counts.total += 1;
  }
  return { vulnerabilities: counts };
};

const emptyAudit = () => ({
  auditReportVersion: 2,
  vulnerabilities: {},
  metadata: auditMetadata({}),
});

const lock = () => ({
  lockfileVersion: 3,
  packages: {
    "": { name: "fixture" },
    "node_modules/parent-lib": { version: "2.0.0" },
    "node_modules/parent-lib/node_modules/vulnerable-lib": { version: "1.0.1" },
    "node_modules/vulnerable-lib": { version: "1.0.2", dev: true },
  },
});

const advisoryOne = () => ({
  source: 1001,
  name: "vulnerable-lib",
  dependency: "vulnerable-lib",
  title: "First fixture advisory",
  url: "https://github.com/advisories/GHSA-1111-2222-3333",
  severity: "moderate",
  cwe: ["CWE-000"],
  cvss: { score: 5.0, vectorString: "fixture" },
  range: "<1.0.3",
});
const advisoryTwo = () => ({
  source: 1002,
  name: "vulnerable-lib",
  dependency: "vulnerable-lib",
  title: "Second fixture advisory",
  url: "https://github.com/advisories/GHSA-4444-5555-6666",
  severity: "high",
  cwe: ["CWE-000"],
  cvss: { score: 7.5, vectorString: "fixture" },
  range: "<1.0.4",
});

const policyAdvisoryOne = () => {
  const advisory = advisoryOne();
  delete advisory.cwe;
  delete advisory.cvss;
  return advisory;
};
const policyAdvisoryTwo = () => {
  const advisory = advisoryTwo();
  delete advisory.cwe;
  delete advisory.cvss;
  return advisory;
};

const instances = () => [
  {
    path: "node_modules/parent-lib/node_modules/vulnerable-lib",
    version: "1.0.1",
    dev: false,
    optional: false,
    devOptional: false,
    peer: false,
    hasInstallScript: false,
  },
  {
    path: "node_modules/vulnerable-lib",
    version: "1.0.2",
    dev: true,
    optional: false,
    devOptional: false,
    peer: false,
    hasInstallScript: false,
  },
];

const highVulnerability = () => ({
  name: "vulnerable-lib",
  severity: "high",
  isDirect: false,
  via: [advisoryTwo(), advisoryOne()],
  effects: ["parent-lib"],
  range: "<1.0.4",
  nodes: [
    "node_modules/vulnerable-lib",
    "node_modules/parent-lib/node_modules/vulnerable-lib",
  ],
  fixAvailable: false,
});

const auditWith = (vulnerability) => {
  const vulnerabilities = { [vulnerability.name]: vulnerability };
  return {
    ...emptyAudit(),
    vulnerabilities,
    metadata: auditMetadata(vulnerabilities),
  };
};

const acceptedPolicy = () => ({
  version: 1,
  acceptedHighAdvisories: [
    {
      module: "vulnerable-lib",
      reason: "fixture acceptance for an unfixed upstream release",
      revisitWhen: "upstream publishes a fixed release",
      isDirect: false,
      via: [policyAdvisoryOne(), policyAdvisoryTwo()],
      effects: ["parent-lib"],
      range: "<1.0.4",
      instances: instances(),
    },
  ],
});

test("an empty audit and empty policy pass with zero counts", () => {
  const result = evaluateAudit(emptyAudit(), lock(), emptyPolicy());
  assert.deepEqual(result.errors, []);
  assert.equal(result.counts.critical, 0);
  assert.equal(result.counts.high, 0);
  assert.equal(result.acceptedHighCount, 0);
});

test("the checked-in policy is structurally valid", () => {
  const policy = JSON.parse(
    readFileSync(
      new URL("./dependency-audit-policy.json", import.meta.url),
      "utf8",
    ),
  );
  assert.deepEqual(validatePolicy(policy), []);
});

test("an exact accepted high vulnerability passes", () => {
  const result = evaluateAudit(
    auditWith(highVulnerability()),
    lock(),
    acceptedPolicy(),
  );
  assert.deepEqual(result.errors, []);
  assert.equal(result.counts.high, 1);
  assert.equal(result.acceptedHighCount, 1);
});

test("finding, effect and instance order do not matter", () => {
  const vulnerability = highVulnerability();
  vulnerability.via.reverse();
  vulnerability.nodes.reverse();
  vulnerability.effects = [...vulnerability.effects].reverse();
  const result = evaluateAudit(
    auditWith(vulnerability),
    lock(),
    acceptedPolicy(),
  );
  assert.deepEqual(result.errors, []);
});

test("an unaccepted high vulnerability fails", () => {
  const result = evaluateAudit(
    auditWith(highVulnerability()),
    lock(),
    emptyPolicy(),
  );
  assert.equal(result.errors.length, 1);
  assert.match(result.errors[0], /unaccepted high advisory/);
  assert.match(result.errors[0], /GHSA-1111-2222-3333\+GHSA-4444-5555-6666/);
});

test("a critical vulnerability is never accepted", () => {
  const vulnerability = { ...highVulnerability(), severity: "critical" };
  const result = evaluateAudit(
    auditWith(vulnerability),
    lock(),
    acceptedPolicy(),
  );
  assert.ok(
    result.errors.some((error) =>
      error.includes("critical advisory is never accepted"),
    ),
  );
});

test("a changed resolved version fails as dependency-shape drift", () => {
  const policy = acceptedPolicy();
  policy.acceptedHighAdvisories[0].instances[0].version = "1.0.0";
  const result = evaluateAudit(auditWith(highVulnerability()), lock(), policy);
  assert.ok(
    result.errors.some((error) =>
      error.includes("accepted high advisory changed dependency shape"),
    ),
  );
});

test("a changed dependency path fails as dependency-shape drift", () => {
  const policy = acceptedPolicy();
  policy.acceptedHighAdvisories[0].instances[0].path =
    "node_modules/other-parent/node_modules/vulnerable-lib";
  const result = evaluateAudit(auditWith(highVulnerability()), lock(), policy);
  assert.ok(
    result.errors.some((error) =>
      error.includes("accepted high advisory changed dependency shape"),
    ),
  );
});

test("a changed dev flag fails as dependency-shape drift", () => {
  const policy = acceptedPolicy();
  policy.acceptedHighAdvisories[0].instances[1].dev = false;
  const result = evaluateAudit(auditWith(highVulnerability()), lock(), policy);
  assert.ok(
    result.errors.some((error) =>
      error.includes("accepted high advisory changed dependency shape"),
    ),
  );
});

test("a changed optional or peer flag fails as dependency-shape drift", () => {
  const policy = acceptedPolicy();
  policy.acceptedHighAdvisories[0].instances[0].optional = true;
  const result = evaluateAudit(auditWith(highVulnerability()), lock(), policy);
  assert.ok(
    result.errors.some((error) =>
      error.includes("accepted high advisory changed dependency shape"),
    ),
  );
});

test("a new advisory in the same vulnerable module fails closed", () => {
  const vulnerability = highVulnerability();
  const extra = policyAdvisoryTwo();
  extra.source = 1003;
  extra.url = "https://github.com/advisories/GHSA-7777-8888-9999";
  vulnerability.via.push(extra);
  const result = evaluateAudit(
    auditWith(vulnerability),
    lock(),
    acceptedPolicy(),
  );
  assert.ok(
    result.errors.some((error) =>
      error.includes("accepted high advisory changed dependency shape"),
    ),
  );
});

test("a changed effects shape fails closed", () => {
  const vulnerability = highVulnerability();
  vulnerability.effects.push("another-parent");
  const result = evaluateAudit(
    auditWith(vulnerability),
    lock(),
    acceptedPolicy(),
  );
  assert.ok(
    result.errors.some((error) =>
      error.includes("accepted high advisory changed dependency shape"),
    ),
  );
});

test("a stale accepted high vulnerability fails", () => {
  const result = evaluateAudit(emptyAudit(), lock(), acceptedPolicy());
  assert.equal(result.errors.length, 1);
  assert.match(result.errors[0], /stale accepted high advisory/);
});

test("duplicate accepted modules are invalid", () => {
  const policy = acceptedPolicy();
  policy.acceptedHighAdvisories.push(
    structuredClone(policy.acceptedHighAdvisories[0]),
  );
  assert.ok(
    validatePolicy(policy).some((error) =>
      error.includes("duplicates accepted vulnerability vulnerable-lib"),
    ),
  );
});

test("invalid instance flags are invalid policy", () => {
  const policy = acceptedPolicy();
  delete policy.acceptedHighAdvisories[0].instances[0].peer;
  assert.ok(
    validatePolicy(policy).some((error) =>
      error.includes("needs a boolean peer flag"),
    ),
  );
});

test("a missing package-lock node fails closed instead of accepting", () => {
  const incompleteLock = lock();
  delete incompleteLock.packages[
    "node_modules/parent-lib/node_modules/vulnerable-lib"
  ];
  const result = evaluateAudit(
    auditWith(highVulnerability()),
    incompleteLock,
    acceptedPolicy(),
  );
  assert.ok(
    result.errors.some((error) =>
      error.includes("missing from package-lock.json"),
    ),
  );
});

test("an unknown npm audit report version fails closed", () => {
  const audit = { ...emptyAudit(), auditReportVersion: 3 };
  const result = evaluateAudit(audit, lock(), emptyPolicy());
  assert.ok(
    result.errors.some((error) =>
      error.includes("npm audit report must be auditReportVersion 2"),
    ),
  );
});

test("metadata that disagrees with the vulnerability objects fails closed", () => {
  const audit = auditWith(highVulnerability());
  audit.metadata.vulnerabilities.high = 0;
  const result = evaluateAudit(audit, lock(), emptyPolicy());
  assert.ok(
    result.errors.some((error) =>
      error.includes("npm audit metadata mismatch for high"),
    ),
  );
});

test("a vulnerability object whose key does not match its module fails closed", () => {
  const audit = auditWith(highVulnerability());
  audit.vulnerabilities = { "another-module": highVulnerability() };
  const result = evaluateAudit(audit, lock(), emptyPolicy());
  assert.ok(
    result.errors.some((error) =>
      error.includes("npm audit metadata mismatch for high"),
    ),
  );
});

test("a mismatched key fails closed even when metadata counts agree", () => {
  const audit = auditWith(highVulnerability());
  audit.vulnerabilities = {
    "another-module": { ...highVulnerability(), severity: "critical" },
  };
  for (const severity of Object.keys(audit.metadata.vulnerabilities))
    audit.metadata.vulnerabilities[severity] = 0;
  audit.metadata.vulnerabilities.total = 0;
  const result = evaluateAudit(audit, lock(), emptyPolicy());
  assert.ok(
    result.errors.some((error) =>
      error.includes("key another-module does not match its name"),
    ),
  );
});

test("the audit includes dev, optional and peer dependencies whatever npm's omit setting", () => {
  const { args } = npmAuditInvocation({});
  for (const type of ["dev", "optional", "peer"])
    assert.ok(args.includes(`--include=${type}`));
});

test("a source advisory worse than its package severity fails closed", () => {
  const vulnerability = highVulnerability();
  vulnerability.severity = "moderate";
  vulnerability.via = [{ ...advisoryTwo(), severity: "critical" }];
  const result = evaluateAudit(auditWith(vulnerability), lock(), emptyPolicy());
  assert.ok(
    result.errors.some((error) =>
      error.includes(
        "advisory severity critical exceeds package severity moderate",
      ),
    ),
  );
});

test("a vulnerabilities array fails closed", () => {
  const audit = emptyAudit();
  audit.vulnerabilities = [];
  const result = evaluateAudit(audit, lock(), emptyPolicy());
  assert.ok(
    result.errors.some((error) =>
      error.includes("npm audit report must contain vulnerabilities"),
    ),
  );
});

test("an unknown vulnerability severity fails closed", () => {
  const vulnerability = { ...highVulnerability(), severity: "unexpected" };
  const result = evaluateAudit(auditWith(vulnerability), lock(), emptyPolicy());
  assert.ok(
    result.errors.some((error) => error.includes("unknown advisory severity")),
  );
});

test("npm audit JSON is still parsed when the command exits nonzero", async () => {
  const expected = emptyAudit();
  const exec = async () => {
    const error = new Error("audit found vulnerabilities");
    error.stdout = JSON.stringify(expected);
    throw error;
  };
  assert.deepEqual(await runNpmAudit({ exec }), expected);
});

test("the package manager invocation is shell-free and uses the npm JavaScript entrypoint", () => {
  const invocation = npmAuditInvocation({
    npm_execpath: "/tools/npm/bin/npm-cli.js",
    npm_node_execpath: "/node/bin/node",
  });
  assert.deepEqual(invocation, {
    command: "/node/bin/node",
    args: [
      "/tools/npm/bin/npm-cli.js",
      "audit",
      "--json",
      "--include=dev",
      "--include=optional",
      "--include=peer",
    ],
  });
});
