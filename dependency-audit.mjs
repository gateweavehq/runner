import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const severityOrder = ["critical", "high", "moderate", "low", "info"];

function sortedStrings(values, label, { allowEmpty = false } = {}) {
  if (
    !Array.isArray(values) ||
    (!allowEmpty && values.length === 0) ||
    values.some((value) => typeof value !== "string" || value.length === 0)
  ) {
    throw new Error(
      `${label} must be a ${allowEmpty ? "string array" : "non-empty string array"}`,
    );
  }
  return [...new Set(values)].sort();
}

function sortShapes(shapes) {
  return shapes.sort((left, right) =>
    JSON.stringify(left).localeCompare(JSON.stringify(right)),
  );
}

function normalizeVia(via, label) {
  if (!Array.isArray(via) || via.length === 0)
    throw new Error(`${label} must have via entries`);
  return sortShapes(
    via.map((entry, index) => {
      const entryLabel = `${label} via ${index + 1}`;
      if (typeof entry === "string" && entry.length > 0) return entry;
      if (!entry || typeof entry !== "object")
        throw new Error(`${entryLabel} must be a reference or object`);
      for (const field of [
        "name",
        "dependency",
        "title",
        "url",
        "severity",
        "range",
      ]) {
        if (typeof entry[field] !== "string" || entry[field].length === 0)
          throw new Error(`${entryLabel} needs ${field}`);
      }
      if (!Number.isSafeInteger(entry.source))
        throw new Error(`${entryLabel} needs a numeric advisory source`);
      if (!severityOrder.includes(entry.severity))
        throw new Error(`${entryLabel} has unknown severity ${entry.severity}`);
      return {
        source: entry.source,
        name: entry.name,
        dependency: entry.dependency,
        title: entry.title,
        url: entry.url,
        severity: entry.severity,
        range: entry.range,
      };
    }),
  );
}

function normalizeInstances(nodes, lock, label) {
  if (!Array.isArray(nodes) || nodes.length === 0)
    throw new Error(`${label} must have installed nodes`);
  return nodes
    .map((node, index) => {
      const nodeLabel = `${label} node ${index + 1}`;
      if (typeof node !== "string" || node.length === 0)
        throw new Error(`${nodeLabel} must be a package-lock path`);
      const locked = lock?.packages?.[node];
      if (!locked || typeof locked !== "object")
        throw new Error(
          `${nodeLabel} is missing from package-lock.json: ${node}`,
        );
      if (typeof locked.version !== "string" || locked.version.length === 0)
        throw new Error(
          `${nodeLabel} has no resolved version in package-lock.json: ${node}`,
        );
      return {
        path: node,
        version: locked.version,
        dev: locked.dev === true,
        optional: locked.optional === true,
        devOptional: locked.devOptional === true,
        peer: locked.peer === true,
        hasInstallScript: locked.hasInstallScript === true,
      };
    })
    .sort((left, right) => left.path.localeCompare(right.path));
}

function normalizeStoredInstances(instances, label) {
  if (!Array.isArray(instances) || instances.length === 0)
    throw new Error(`${label} must have instances`);
  return instances
    .map((instance, index) => {
      const instanceLabel = `${label} instance ${index + 1}`;
      if (!instance || typeof instance !== "object")
        throw new Error(`${instanceLabel} must be an object`);
      for (const field of ["path", "version"]) {
        if (typeof instance[field] !== "string" || instance[field].length === 0)
          throw new Error(`${instanceLabel} needs ${field}`);
      }
      for (const field of [
        "dev",
        "optional",
        "devOptional",
        "peer",
        "hasInstallScript",
      ]) {
        if (typeof instance[field] !== "boolean")
          throw new Error(`${instanceLabel} needs a boolean ${field} flag`);
      }
      return {
        path: instance.path,
        version: instance.version,
        dev: instance.dev,
        optional: instance.optional,
        devOptional: instance.devOptional,
        peer: instance.peer,
        hasInstallScript: instance.hasInstallScript,
      };
    })
    .sort((left, right) => left.path.localeCompare(right.path));
}

function normalizeActualShape(vulnerability, lock, label) {
  if (!vulnerability || typeof vulnerability !== "object")
    throw new Error(`${label} must be an object`);
  if (typeof vulnerability.name !== "string" || vulnerability.name.length === 0)
    throw new Error(`${label} needs a module name`);
  if (!severityOrder.includes(vulnerability.severity))
    throw new Error(`${label} has unknown severity ${vulnerability.severity}`);
  if (typeof vulnerability.isDirect !== "boolean")
    throw new Error(`${label} needs a boolean isDirect flag`);
  if (
    typeof vulnerability.range !== "string" ||
    vulnerability.range.length === 0
  )
    throw new Error(`${label} needs a vulnerable range`);
  return {
    isDirect: vulnerability.isDirect,
    via: normalizeVia(vulnerability.via, label),
    effects: sortedStrings(vulnerability.effects, `${label} effects`, {
      allowEmpty: true,
    }),
    range: vulnerability.range,
    instances: normalizeInstances(vulnerability.nodes, lock, label),
  };
}

function normalizePolicyShape(entry, label) {
  if (typeof entry.isDirect !== "boolean")
    throw new Error(`${label} needs a boolean isDirect flag`);
  if (typeof entry.range !== "string" || entry.range.length === 0)
    throw new Error(`${label} needs a vulnerable range`);
  return {
    isDirect: entry.isDirect,
    via: normalizeVia(entry.via, label),
    effects: sortedStrings(entry.effects, `${label} effects`, {
      allowEmpty: true,
    }),
    range: entry.range,
    instances: normalizeStoredInstances(entry.instances, label),
  };
}

export function validatePolicy(policy) {
  const errors = [];
  if (
    !policy ||
    typeof policy !== "object" ||
    policy.version !== 1 ||
    !Array.isArray(policy.acceptedHighAdvisories)
  ) {
    return [
      "dependency audit policy must be version 1 with acceptedHighAdvisories",
    ];
  }
  const seen = new Set();
  for (const [index, entry] of policy.acceptedHighAdvisories.entries()) {
    const label = `policy entry ${index + 1}`;
    if (!entry || typeof entry !== "object") {
      errors.push(`${label} must be an object`);
      continue;
    }
    if (typeof entry.module !== "string" || entry.module.length === 0) {
      errors.push(`${label} needs a module`);
      continue;
    }
    if (seen.has(entry.module))
      errors.push(`${label} duplicates accepted vulnerability ${entry.module}`);
    seen.add(entry.module);
    for (const field of ["reason", "revisitWhen"]) {
      if (typeof entry[field] !== "string" || entry[field].length === 0)
        errors.push(`${label} needs ${field}`);
    }
    try {
      normalizePolicyShape(entry, label);
    } catch (error) {
      errors.push(error.message);
    }
  }
  return errors;
}

function sourceLabels(vulnerability) {
  const labels = (Array.isArray(vulnerability?.via) ? vulnerability.via : [])
    .filter((entry) => entry && typeof entry === "object")
    .map((entry) => {
      const ghsa =
        typeof entry.url === "string" ? entry.url.split("/").pop() : null;
      return ghsa || String(entry.source);
    });
  return labels.length > 0
    ? labels.sort().join("+")
    : "transitive advisory shape";
}

function advisoryLabel(vulnerability) {
  return `${sourceLabels(vulnerability)} (${vulnerability?.name ?? "unknown module"})`;
}

function flagSummary(instance) {
  const flags = [];
  if (instance.dev) flags.push("dev");
  if (instance.optional) flags.push("optional");
  if (instance.devOptional) flags.push("dev-optional");
  if (instance.peer) flags.push("peer");
  if (instance.hasInstallScript) flags.push("install-script");
  return flags.length > 0 ? flags.join("/") : "runtime";
}

function shapeSummary(shape) {
  const via = shape.via
    .map((entry) =>
      typeof entry === "string" ? `ref:${entry}` : `source:${entry.source}`,
    )
    .join(",");
  const instances = shape.instances
    .map(
      (instance) =>
        `${instance.path}@${instance.version} ${flagSummary(instance)}`,
    )
    .join("; ");
  return `${shape.isDirect ? "direct" : "transitive"} range ${shape.range}; via ${via}; effects [${shape.effects.join(", ")}]; instances ${instances}`;
}

function vulnerabilitiesOf(audit, errors) {
  if (!audit?.vulnerabilities || typeof audit.vulnerabilities !== "object")
    return [];
  const vulnerabilities = [];
  for (const [key, vulnerability] of Object.entries(audit.vulnerabilities)) {
    if (!vulnerability || typeof vulnerability !== "object") {
      errors.push(`npm audit vulnerability ${key} is not an object`);
    } else if (vulnerability.name !== key) {
      errors.push(
        `npm audit vulnerability key ${key} does not match its name ${vulnerability.name}`,
      );
    } else {
      vulnerabilities.push(vulnerability);
    }
  }
  return vulnerabilities;
}

export function evaluateAudit(audit, lock, policy) {
  const errors = validatePolicy(policy);
  if (audit?.auditReportVersion !== 2)
    errors.push("npm audit report must be auditReportVersion 2");
  if (
    !audit?.vulnerabilities ||
    typeof audit.vulnerabilities !== "object" ||
    Array.isArray(audit.vulnerabilities)
  )
    errors.push("npm audit report must contain vulnerabilities");
  if (!lock?.packages || typeof lock.packages !== "object")
    errors.push("package-lock.json must contain packages");

  const vulnerabilities = vulnerabilitiesOf(audit, errors);
  const counts = Object.fromEntries(
    severityOrder.map((severity) => [severity, 0]),
  );
  for (const vulnerability of vulnerabilities) {
    // npm sets a package's severity to the worst of its advisories; a report
    // where a source advisory is worse than its package is malformed.
    const rank = severityOrder.indexOf(vulnerability.severity);
    for (const entry of Array.isArray(vulnerability.via)
      ? vulnerability.via
      : []) {
      if (
        entry &&
        typeof entry === "object" &&
        (!severityOrder.includes(entry.severity) ||
          rank < 0 ||
          severityOrder.indexOf(entry.severity) < rank)
      )
        errors.push(
          `npm audit advisory severity ${entry.severity} exceeds package severity ${vulnerability.severity}: ${advisoryLabel(vulnerability)}`,
        );
    }
    if (
      typeof vulnerability.severity === "string" &&
      Object.hasOwn(counts, vulnerability.severity)
    ) {
      counts[vulnerability.severity] += 1;
    } else {
      errors.push(
        `unknown advisory severity ${vulnerability.severity}: ${advisoryLabel(vulnerability)}`,
      );
    }
  }

  const metadataCounts = audit?.metadata?.vulnerabilities;
  if (!metadataCounts || typeof metadataCounts !== "object") {
    errors.push("npm audit report must contain vulnerability metadata");
  } else {
    for (const severity of severityOrder) {
      if (metadataCounts[severity] !== counts[severity])
        errors.push(
          `npm audit metadata mismatch for ${severity}: metadata ${metadataCounts[severity]}, vulnerabilities ${counts[severity]}`,
        );
    }
    const total = severityOrder.reduce(
      (sum, severity) => sum + counts[severity],
      0,
    );
    if (metadataCounts.total !== total)
      errors.push(
        `npm audit metadata mismatch for total: metadata ${metadataCounts.total}, vulnerabilities ${total}`,
      );
  }

  for (const vulnerability of vulnerabilities.filter(
    (item) => item.severity === "critical",
  )) {
    errors.push(
      `critical advisory is never accepted: ${advisoryLabel(vulnerability)}`,
    );
  }

  const accepted = new Map();
  if (Array.isArray(policy?.acceptedHighAdvisories)) {
    for (const entry of policy.acceptedHighAdvisories) {
      if (typeof entry?.module === "string" && entry.module.length > 0)
        accepted.set(entry.module, entry);
    }
  }

  const consumed = new Set();
  const acceptedHigh = [];
  for (const vulnerability of vulnerabilities.filter(
    (item) => item.severity === "high",
  )) {
    if (
      typeof vulnerability.name !== "string" ||
      vulnerability.name.length === 0
    ) {
      errors.push("high advisory is missing its module name");
      continue;
    }
    const entry = accepted.get(vulnerability.name);
    if (!entry) {
      errors.push(`unaccepted high advisory: ${advisoryLabel(vulnerability)}`);
      continue;
    }
    consumed.add(vulnerability.name);
    let actualShape;
    let expectedShape;
    try {
      actualShape = normalizeActualShape(
        vulnerability,
        lock,
        `audit vulnerability ${vulnerability.name}`,
      );
      expectedShape = normalizePolicyShape(
        entry,
        `policy entry ${vulnerability.name}`,
      );
    } catch (error) {
      errors.push(error.message);
      continue;
    }
    if (JSON.stringify(actualShape) !== JSON.stringify(expectedShape)) {
      errors.push(
        `accepted high advisory changed dependency shape: ${advisoryLabel(vulnerability)}\n` +
          `  expected: ${shapeSummary(expectedShape)}\n` +
          `  actual:   ${shapeSummary(actualShape)}`,
      );
    } else {
      acceptedHigh.push(advisoryLabel(vulnerability));
    }
  }

  for (const module of accepted.keys()) {
    if (!consumed.has(module))
      errors.push(`stale accepted high advisory in policy: ${module}`);
  }

  return {
    errors,
    counts,
    acceptedHighCount: acceptedHigh.length,
    acceptedHigh,
  };
}

// Include every dependency type, so an inherited omit setting (for example
// NODE_ENV=production) cannot hide a dev-only advisory from the gate.
const auditArgs = [
  "audit",
  "--json",
  "--include=dev",
  "--include=optional",
  "--include=peer",
];

export function npmAuditInvocation(env = process.env) {
  const manager = env.npm_execpath;
  if (!manager) return { command: "npm", args: [...auditArgs] };
  if (/\.(cjs|mjs|js)$/i.test(manager)) {
    return {
      command: env.npm_node_execpath || process.execPath,
      args: [manager, ...auditArgs],
    };
  }
  return { command: manager, args: [...auditArgs] };
}

export async function runNpmAudit({
  cwd = process.cwd(),
  exec = execFileAsync,
} = {}) {
  const options = { cwd, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 };
  const invocation = npmAuditInvocation();
  try {
    const { stdout } = await exec(invocation.command, invocation.args, options);
    return JSON.parse(stdout);
  } catch (error) {
    if (typeof error.stdout === "string" && error.stdout.trim().startsWith("{"))
      return JSON.parse(error.stdout);
    throw new Error(`npm audit did not produce JSON: ${error.message}`);
  }
}

export async function checkDependencyAudit({
  cwd = process.cwd(),
  policyPath,
  exec,
} = {}) {
  const policyUrl =
    policyPath ?? new URL("./dependency-audit-policy.json", import.meta.url);
  const policy = JSON.parse(await readFile(policyUrl, "utf8"));
  const lock = JSON.parse(
    await readFile(join(cwd, "package-lock.json"), "utf8"),
  );
  const audit = await runNpmAudit({ cwd, exec });
  return evaluateAudit(audit, lock, policy);
}

async function main() {
  const result = await checkDependencyAudit();
  if (result.errors.length > 0) {
    for (const error of result.errors)
      console.error(`dependency audit error: ${error}`);
    process.exitCode = 1;
    return;
  }
  console.log(
    `Dependency audit passed: ${result.counts.critical} critical; ` +
      `${result.acceptedHighCount} high advisories match the exact accepted policy; ` +
      `${result.counts.moderate} moderate, ${result.counts.low} low and ${result.counts.info} info advisories are reported but not gated.`,
  );
  for (const advisory of result.acceptedHigh)
    console.log(`accepted high: ${advisory}`);
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
