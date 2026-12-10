// Simulation run client for virtmcu-ci action (POST /v1/runs, poll status, download artifacts, emit JUnit + Step Summary).
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

// Canonical snake_case wire strings (GrantPolicy::as_str()).
export const VALID_GRANT_POLICIES = new Set(["flat", "wide", "verdict_aligned"]);

// An input is set iff its value is a non-empty string: action.yml forwards every input, empty or not.
const isSet = (v) => v !== undefined && v !== "";

// The first set value of an action input (INPUT_<NAME>) or its VIRTMCU_* twin.
function readInput(env, inputName, twinName) {
  for (const v of [env[`INPUT_${inputName.toUpperCase()}`], env[twinName]]) {
    if (isSet(v)) return v;
  }
  return undefined;
}

// Inputs that shape the run request; a .usda scenario file declares all of them (except firmware), so none may accompany it.
const RUN_SHAPING_INPUTS = [
  ["world", "VIRTMCU_WORLD"],
  ["console-input", "VIRTMCU_CONSOLE_INPUT"],
  ["pass-regex", "VIRTMCU_PASS_REGEX"],
  ["pass-regex-node", "VIRTMCU_PASS_REGEX_NODE"],
  ["fail-regex", "VIRTMCU_FAIL_REGEX"],
  ["fail-regex-node", "VIRTMCU_FAIL_REGEX_NODE"],
  ["timeout-vtime-ms", "VIRTMCU_TIMEOUT_VTIME_MS"],
  ["quantum-ns", "VIRTMCU_QUANTUM_NS"],
  ["grant-policy", "VIRTMCU_GRANT_POLICY"],
];

function parseGrantPolicy(raw) {
  if (raw === undefined) return undefined;
  if (!VALID_GRANT_POLICIES.has(raw)) {
    throw new Error(
      `invalid grant_policy '${raw}' (must be one of ${[...VALID_GRANT_POLICIES].join(", ")})`,
    );
  }
  return raw;
}

function parseConsoleInput(raw) {
  if (raw === undefined) return undefined;
  let parsed;
  try {
    parsed = JSON.parse(raw.trim());
  } catch (e) {
    throw new Error(`invalid console_input JSON: ${e.message}`);
  }
  if (!Array.isArray(parsed)) {
    throw new Error("console_input must be a JSON array of entries");
  }
  return parsed;
}

function collectUsdaLayers(worldFile, repoRoot) {
  const worldDir = path.dirname(worldFile);
  const worldUsda = fs.readFileSync(worldFile, "utf8");
  const worldLayers = {};
  const visited = new Set([fs.realpathSync(worldFile)]);

  function walk(usdaText, baseDir) {
    const refRe = /@([^@\n]+\.usda)@/g;
    let match;
    while ((match = refRe.exec(usdaText)) !== null) {
      const refPath = match[1].trim();
      const resolved = path.resolve(baseDir, refPath);
      const real = fs.realpathSync(resolved);
      if (!real.startsWith(repoRoot + path.sep) && real !== repoRoot) {
        throw new Error(`USDA layer reference '${refPath}' escapes repository root`);
      }
      const relKey = path.relative(worldDir, real).split(path.sep).join("/");
      if (relKey.startsWith("..") || path.isAbsolute(relKey)) {
        throw new Error(`USDA layer '${refPath}' must live under world directory '${worldDir}'`);
      }
      if (!visited.has(real)) {
        visited.add(real);
        const content = fs.readFileSync(real, "utf8");
        worldLayers[relKey] = content;
        walk(content, path.dirname(real));
      }
    }
  }

  walk(worldUsda, worldDir);
  return { world_usda: worldUsda, world_layers: worldLayers };
}

function resolveScenarioWorldBundle(scenarioPath, scenarioUsda) {
  const m = scenarioUsda.match(/^\s*custom\s+string\s+world\s*=\s*"([^"]+)"/m);
  if (!m) return {};
  const worldSpec = m[1].trim();
  if (!worldSpec.endsWith(".usda")) return {};
  const scenarioDir = path.dirname(scenarioPath);
  const candidates = [path.resolve(scenarioDir, worldSpec), path.resolve(process.cwd(), worldSpec)];
  const worldFile = candidates.find((p) => fs.existsSync(p));
  if (!worldFile) {
    throw new Error(`Referenced world USDA '${worldSpec}' not found`);
  }
  const repoRoot = fs.realpathSync(process.cwd());
  return collectUsdaLayers(worldFile, repoRoot);
}

// The run spec in plan form plus the root its relative firmware paths resolve against.
function resolveRunSpec(env) {
  const scenarioPath = readInput(env, "scenario", "VIRTMCU_SCENARIO");
  if (scenarioPath !== undefined) {
    const conflicts = RUN_SHAPING_INPUTS.filter(([name, twin]) => readInput(env, name, twin) !== undefined).map(
      ([name]) => name,
    );
    if (conflicts.length > 0) {
      throw new Error(`Cannot specify both scenario and run-shaping inputs (${conflicts.join(", ")})`);
    }
    if (!scenarioPath.endsWith(".usda")) {
      throw new Error(
        `Unsupported scenario format (expected .usda, got '${scenarioPath}'): TOML scenario files are no longer supported`,
      );
    }
    const firmware = readInput(env, "firmware", "VIRTMCU_FIRMWARE");
    if (firmware === undefined) {
      throw new Error("INPUT_FIRMWARE or VIRTMCU_FIRMWARE is required when INPUT_SCENARIO is specified");
    }
    const fullPath = path.resolve(scenarioPath);
    const scenario_usda = fs.readFileSync(fullPath, "utf8");
    const worldBundle = resolveScenarioWorldBundle(fullPath, scenario_usda);
    return {
      plan: {
        name: path.basename(fullPath, ".usda"),
        scenario_usda,
        ...worldBundle,
        firmware,
      },
      firmwareRoot: env.VIRTMCU_FIRMWARE_ROOT || process.cwd(),
    };
  }

  const world = readInput(env, "world", "VIRTMCU_WORLD");
  if (world === undefined) throw new Error("INPUT_WORLD or VIRTMCU_WORLD (or INPUT_SCENARIO) is required");
  const plan = {
    name: world,
    world,
    firmware: readInput(env, "firmware", "VIRTMCU_FIRMWARE"),
    timeout_vtime_ms: Number(readInput(env, "timeout-vtime-ms", "VIRTMCU_TIMEOUT_VTIME_MS") ?? 60000),
    pass_regex: readInput(env, "pass-regex", "VIRTMCU_PASS_REGEX"),
    pass_regex_node: readInput(env, "pass-regex-node", "VIRTMCU_PASS_REGEX_NODE"),
    fail_regex: readInput(env, "fail-regex", "VIRTMCU_FAIL_REGEX"),
    fail_regex_node: readInput(env, "fail-regex-node", "VIRTMCU_FAIL_REGEX_NODE"),
    console_input: parseConsoleInput(readInput(env, "console-input", "VIRTMCU_CONSOLE_INPUT")),
    quantum_ns: readInput(env, "quantum-ns", "VIRTMCU_QUANTUM_NS") !== undefined ? Number(readInput(env, "quantum-ns", "VIRTMCU_QUANTUM_NS")) : undefined,
    grant_policy: parseGrantPolicy(readInput(env, "grant-policy", "VIRTMCU_GRANT_POLICY")),
  };
  return { plan, firmwareRoot: env.VIRTMCU_FIRMWARE_ROOT || process.cwd() };
}

// The POST /v1/runs body for a plan; firmware paths resolve through parseFirmware, the one path rule.
function buildRunBody(plan, firmwareRoot) {
  if (plan.scenario_usda !== undefined) {
    return {
      scenario_usda: plan.scenario_usda,
      ...(plan.world_usda !== undefined ? { world_usda: plan.world_usda } : {}),
      ...(plan.world_layers && Object.keys(plan.world_layers).length > 0
        ? { world_layers: plan.world_layers }
        : {}),
      firmware: parseFirmware(plan.firmware, firmwareRoot),
    };
  }
  return {
    world: plan.world,
    firmware: parseFirmware(plan.firmware, firmwareRoot),
    timeout_vtime_ms: plan.timeout_vtime_ms,
    ...(plan.pass_regex !== undefined ? { pass_regex: plan.pass_regex } : {}),
    ...(plan.pass_regex_node !== undefined ? { pass_regex_node: plan.pass_regex_node } : {}),
    ...(plan.fail_regex !== undefined ? { fail_regex: plan.fail_regex } : {}),
    ...(plan.fail_regex_node !== undefined ? { fail_regex_node: plan.fail_regex_node } : {}),
    ...(plan.console_input?.length ? { console_input: plan.console_input } : {}),
    ...(plan.quantum_ns !== undefined ? { quantum_ns: plan.quantum_ns } : {}),
    ...(plan.grant_policy !== undefined ? { grant_policy: plan.grant_policy } : {}),
  };
}

export function escapeXml(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export function formatJunit({ outcome, exitCode, consoleText = "", finalVtimeNs = 0, fault = null }) {
  const durationS = ((finalVtimeNs || 0) / 1_000_000_000).toFixed(6);
  let failures = 0;
  let errors = 0;
  let failureElement = "";

  let details = `Outcome: ${outcome}\nExit Code: ${exitCode}\n`;
  if (fault) {
    details += `Fault PC: 0x${fault.fault_pc.toString(16)}\nCFSR: 0x${fault.cfsr.toString(16)}\n`;
  }

  if (outcome === "fail") {
    failures = 1;
    const msg = escapeXml("simulation failed");
    const text = escapeXml(details);
    failureElement = `    <failure message="${msg}" type="Failure">${text}</failure>\n`;
  } else if (outcome === "timeout" || outcome === "timed_out_stalled") {
    errors = 1;
    const msg = escapeXml(outcome === "timeout" ? "simulation timed out" : "simulation stalled");
    const text = escapeXml(details);
    failureElement = `    <error message="${msg}" type="Timeout">${text}</error>\n`;
  } else if (outcome === "error") {
    errors = 1;
    const msg = escapeXml("simulation error");
    const text = escapeXml(details);
    failureElement = `    <error message="${msg}" type="Error">${text}</error>\n`;
  }

  const escapedConsole = escapeXml(consoleText);
  return `<?xml version="1.0" encoding="UTF-8"?>
<testsuites tests="1" failures="${failures}" errors="${errors}" time="${durationS}">
  <testsuite name="simulation" tests="1" failures="${failures}" errors="${errors}" time="${durationS}">
    <testcase name="simulation" classname="virtmcu" time="${durationS}">
${failureElement}      <system-out>${escapedConsole}</system-out>
    </testcase>
  </testsuite>
</testsuites>
`;
}

export const WIRESHARK_UAT_NAME = "ieee802154_keys.uat";

// Wireshark's `ieee802154_keys` UAT (key, key index, key hash) for every distinct Thread network key the
// scenario's console input declares via `dataset networkkey <32 hex>` or `networkkey <32 hex>`; null when it declares none.
// "Thread hash" makes Wireshark derive the MLE and MAC keys from the network key itself.
export function wiresharkKeyFile(consoleInput) {
  const keys = new Set();
  for (const entry of consoleInput ?? []) {
    const text = entry.data ?? entry.line ?? "";
    for (const m of String(text).matchAll(/(?:dataset\s+networkkey|networkkey)\s+([0-9a-fA-F]{32})/g)) {
      keys.add(m[1].toLowerCase());
    }
  }
  if (keys.size === 0) return null;
  return [...keys].map((k) => `"${k}","1","Thread hash"\n`).join("");
}

export function parsePcapFrameCount(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 24) {
    throw new Error(`pcap too short (${buf ? buf.length : 0} bytes < 24-byte header)`);
  }
  const magicLE = buf.readUInt32LE(0);
  let littleEndian;
  if (magicLE === 0xa1b2c3d4) {
    littleEndian = true;
  } else if (magicLE === 0xd4c3b2a1) {
    littleEndian = false;
  } else {
    throw new Error(`bad pcap magic: 0x${magicLE.toString(16)}`);
  }
  let off = 24;
  let frames = 0;
  while (off + 16 <= buf.length) {
    const inclLen = littleEndian ? buf.readUInt32LE(off + 8) : buf.readUInt32BE(off + 8);
    if (off + 16 + inclLen > buf.length) {
      throw new Error(`truncated pcap frame ${frames + 1} at offset ${off}`);
    }
    off += 16 + inclLen;
    frames += 1;
  }
  return frames;
}

export function parseWorldTopologyMermaid(worldUsda) {
  if (!worldUsda || typeof worldUsda !== "string") return null;
  const nodeMatches = [...worldUsda.matchAll(/def\s+"(node\d+)"[\s\S]*?(?=\n\s{4,8}def\s+"|\n\s{4}def\s+"topology")/g)];
  const nodes = new Map();
  for (const m of nodeMatches) {
    const name = m[1];
    const mcuMatch = m[0].match(/string\s+mcu\s*=\s*"([^"]+)"/);
    nodes.set(name, mcuMatch ? mcuMatch[1] : "mcu");
  }
  const linksSection = worldUsda.match(/def\s+"links"\s*\{([\s\S]*?)\n\s{4}\}/);
  if (!linksSection) return null;

  const lines = ["flowchart LR"];
  for (const [name, mcu] of nodes.entries()) {
    lines.push(`  ${name}["${name} (${mcu})"]`);
  }
  const linkBlocks = linksSection[1].matchAll(/def\s+"([^"]+)"\s*\{([\s\S]*?)\n\s{12}\}/g);
  let edgeCount = 0;
  for (const lb of linkBlocks) {
    const linkName = lb[1];
    const body = lb[2];
    const typeMatch = body.match(/string\s+type\s*=\s*"([^"]+)"/);
    const linkType = typeMatch ? typeMatch[1] : "link";
    if (linkType === "uart" || linkType === "physics-sensor") continue;
    const relMatch = body.match(/rel\s+nodes\s*=\s*\[([^\]]+)\]/);
    if (!relMatch) continue;
    const targets = [...relMatch[1].matchAll(/<\/world\/nodes\/([^>]+)>/g)].map((r) => r[1]);
    if (targets.length === 2) {
      lines.push(`  ${targets[0]} <-->|"${linkName} (${linkType})"| ${targets[1]}`);
      edgeCount += 1;
    } else if (targets.length > 2) {
      const hubId = `hub_${linkName}`;
      lines.push(`  ${hubId}(("${linkName} (${linkType})"))`);
      for (const t of targets) {
        lines.push(`  ${t} --- ${hubId}`);
      }
      edgeCount += 1;
    }
  }
  return edgeCount > 0 ? lines.join("\n") : null;
}

export function resolveArtifactFile(runDir, friendlyName) {
  const runJsonPath = path.join(runDir, "run.json");
  if (fs.existsSync(runJsonPath)) {
    try {
      const meta = JSON.parse(fs.readFileSync(runJsonPath, "utf8"));
      const names = (meta.result || meta).artifact_names || {};
      if (names[friendlyName]) {
        const p = path.join(runDir, "artifacts", path.basename(names[friendlyName]));
        if (fs.existsSync(p)) return p;
      }
    } catch (_) {}
  }
  for (const cand of [
    path.join(runDir, friendlyName),
    path.join(runDir, "artifacts", friendlyName),
  ]) {
    if (fs.existsSync(cand)) return cand;
  }
  return null;
}

export function formatSummary({
  outcome,
  exitCode,
  finalVtimeNs = 0,
  fault = null,
  artifacts = [],
  tsharkCommand = null,
  replayUrl = null,
  determinism = null,
  pcapFrames = null,
  topologyMermaid = null,
  consoleSummary = null,
}) {
  let out = "# VirtMCU Simulation Run Summary\n\n";
  out += `- **Outcome**: ${outcome}\n`;
  out += `- **Exit Code**: ${exitCode}\n`;
  out += `- **Final Virtual Time**: ${finalVtimeNs} ns\n`;
  if (determinism) {
    out += `- **Determinism**: Bit-identical x${determinism.runs} (\`sha256:${determinism.sha256}\`)\n`;
  }
  if (typeof pcapFrames === "number") {
    out += `- **Captured Frames**: ${pcapFrames} frame(s) in \`sim.pcap\`\n`;
  }
  if (replayUrl) {
    out += `- **Inspect / Replay on VirtMCU**: [Open in VirtMCU](${replayUrl})\n`;
  }

  if (topologyMermaid) {
    out += "\n## World Topology\n\n";
    out += `\`\`\`mermaid\n${topologyMermaid}\n\`\`\`\n`;
  }

  if (fault) {
    out += "\n## Fault Details\n\n";
    out += `- **Fault PC**: 0x${fault.fault_pc.toString(16)}\n`;
    out += `- **CFSR**: 0x${fault.cfsr.toString(16)}\n`;
    out += `- **HFSR**: 0x${fault.hfsr.toString(16)}\n`;
    out += `- **BFAR**: 0x${fault.bfar.toString(16)}\n`;
  }

  if (consoleSummary && Object.keys(consoleSummary).length > 0) {
    out += "\n## Console Output\n\n";
    for (const [node, text] of Object.entries(consoleSummary).sort(([a], [b]) => a.localeCompare(b))) {
      const trimmed = String(text || "").trim();
      const tail = trimmed.length > 1500 ? `...\n${trimmed.slice(-1500)}` : trimmed;
      out += `<details><summary>node${node}</summary>\n\n\`\`\`\n${tail}\n\`\`\`\n\n</details>\n\n`;
    }
  }

  if (artifacts && artifacts.length > 0) {
    out += "\n## Artifacts\n\n";
    const sorted = [...artifacts].sort();
    for (const art of sorted) {
      out += `- [${art}](${art})\n`;
    }
  }

  if (tsharkCommand) {
    out += "\n## Decrypting sim.pcap\n\n";
    out += `The scenario's Thread network key is in \`${WIRESHARK_UAT_NAME}\`:\n\n`;
    out += `\`\`\`\n${tsharkCommand}\n\`\`\`\n`;
  }

  return out;
}

export function parseFirmware(input, firmwareRoot = "") {
  if (!input) {
    throw new Error("firmware input is required");
  }

  let map = {};
  if (typeof input === "object" && input !== null) {
    map = input;
  } else if (typeof input === "string") {
    const trimmed = input.trim();
    if (trimmed.startsWith("{")) {
      map = JSON.parse(trimmed);
    } else if (trimmed.includes("\n") || trimmed.includes(":")) {
      const lines = trimmed.split("\n");
      for (const line of lines) {
        const l = line.trim();
        if (!l || l.startsWith("#")) continue;
        const idx = l.indexOf(":");
        if (idx !== -1) {
          const k = l.slice(0, idx).trim();
          const v = l.slice(idx + 1).trim();
          map[k] = v;
        }
      }
    }
    if (Object.keys(map).length === 0) {
      map = { "0": trimmed };
    }
  }

  const result = {};
  for (const [nodeId, relPath] of Object.entries(map)) {
    const fullPath = path.isAbsolute(relPath) ? relPath : path.resolve(firmwareRoot, relPath);
    if (!fs.existsSync(fullPath)) {
      throw new Error(`firmware file for node ${nodeId} not found at: ${fullPath}`);
    }
    const buf = fs.readFileSync(fullPath);
    if (buf.length < 4 || buf[0] !== 0x7f || buf[1] !== 0x45 || buf[2] !== 0x4c || buf[3] !== 0x46) {
      throw new Error(`node ${nodeId} firmware is not a valid ELF binary`);
    }
    result[nodeId] = buf.toString("base64");
  }
  return result;
}

function parseCapacityRetryMsFromText(status, text) {
  const isCapacityStatus = status === 409 || status === 429 || status === 503;
  if (!isCapacityStatus) return null;
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch (_) {}
  const errObj = parsed?.error && typeof parsed.error === "object" ? parsed.error : parsed;
  const code = String(errObj?.code || "").toLowerCase();
  const msg = String(errObj?.message || text || "");
  const isCapacity =
    code === "at_capacity" ||
    /AtCapacity/i.test(msg) ||
    status === 429 ||
    status === 503;
  if (!isCapacity) return null;
  const retrySec =
    typeof errObj?.retry_after_s === "number"
      ? errObj.retry_after_s
      : typeof parsed?.retry_after_s === "number"
      ? parsed.retry_after_s
      : Number(msg.match(/retry_after_s:\s*(\d+)/i)?.[1]);
  return Number.isFinite(retrySec) && retrySec > 0 ? retrySec * 1000 : 30_000;
}

function parseCapacityRetryMsFromResult(runResult) {
  if (!runResult) return null;
  const outcome = runResult.outcome || runResult.result?.outcome;
  if (outcome !== "error" && runResult.status !== "error") return null;
  const errStr = String(runResult.error || runResult.result?.error || "");
  const isCapacity =
    /AtCapacity/i.test(errStr) ||
    String(runResult.error_code || "").toLowerCase() === "at_capacity";
  if (!isCapacity) return null;
  const retrySec =
    typeof runResult.retry_after_s === "number"
      ? runResult.retry_after_s
      : Number(errStr.match(/retry_after_s:\s*(\d+)/i)?.[1]);
  return Number.isFinite(retrySec) && retrySec > 0 ? retrySec * 1000 : 30_000;
}

export async function submitRun({ api, accessToken, body, fetchImpl = fetch }) {
  const url = `${api.replace(/\/+$/, "")}/v1/runs`;
  const res = await fetchImpl(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    const text = await res.text();
    const err = new Error(`HTTP ${res.status}: ${text}`);
    err.status = res.status;
    err.exitCode = 1;
    err.retryAfterMs = parseCapacityRetryMsFromText(res.status, text);
    throw err;
  }

  const data = await res.json();
  const runId = data.run_id || data.id;
  if (!runId) {
    throw new Error("API returned no run_id in response");
  }
  return {
    runId,
    scenarioName: data.scenario_name,
    consoleInput: data.console_input,
  };
}

export async function pollRun({
  api,
  accessToken,
  runId,
  fetchImpl = fetch,
  pollIntervalMs = 1000,
  pollTimeoutMs = 300000,
}) {
  const url = `${api.replace(/\/+$/, "")}/v1/runs/${runId}`;
  const start = Date.now();
  let currentIntervalMs = Math.min(50, pollIntervalMs);

  while (true) {
    if (Date.now() - start > pollTimeoutMs) {
      const err = new Error(`poll timeout: run ${runId} did not complete within ${pollTimeoutMs}ms`);
      err.exitCode = 1;
      throw err;
    }

    const res = await fetchImpl(url, {
      headers: {
        Authorization: `Bearer ${accessToken}`,
      },
    });

    if (!res.ok) {
      const text = await res.text();
      const elapsed = Date.now() - start;
      const transient404 = res.status === 404 && elapsed < 15_000;
      const transientGateway = res.status === 429 || res.status === 502 || res.status === 503 || res.status === 504;
      if ((transient404 || transientGateway) && elapsed < pollTimeoutMs) {
        await new Promise((resolve) => setTimeout(resolve, currentIntervalMs));
        currentIntervalMs = Math.min(currentIntervalMs * 2, pollIntervalMs);
        continue;
      }
      const err = new Error(`HTTP ${res.status}: ${text}`);
      err.status = res.status;
      err.exitCode = 1;
      throw err;
    }

    const data = await res.json();
    if (data.status === "completed" || data.status === "error") {
      return data;
    }

    await new Promise((resolve) => setTimeout(resolve, currentIntervalMs));
    currentIntervalMs = Math.min(currentIntervalMs * 2, pollIntervalMs);
  }
}

export async function downloadArtifacts({
  api,
  accessToken,
  runResult,
  outDir,
  fetchImpl = fetch,
}) {
  const artifactsDir = path.join(outDir, "artifacts");
  fs.mkdirSync(artifactsDir, { recursive: true });

  fs.writeFileSync(path.join(outDir, "run.json"), JSON.stringify(runResult, null, 2) + "\n");

  const links = [];
  if (Array.isArray(runResult.artifacts)) {
    links.push(...runResult.artifacts);
  }
  if (runResult.result && Array.isArray(runResult.result.artifacts)) {
    links.push(...runResult.result.artifacts);
  }

  for (const link of links) {
    const filename = path.basename(link);
    const fullUrl = link.startsWith("http")
      ? link
      : `${api.replace(/\/+$/, "")}${link.startsWith("/") ? "" : "/"}${link}`;

    const res = await fetchImpl(fullUrl, {
      headers: {
        Authorization: `Bearer ${accessToken}`,
      },
    });

    if (res.ok) {
      const data = Buffer.from(await res.arrayBuffer());
      fs.writeFileSync(path.join(artifactsDir, filename), data);
    }
  }

  const artNames = runResult.result?.artifact_names ?? runResult.artifact_names ?? {};
  for (const [friendlyName, apiPath] of Object.entries(artNames)) {
    const src = path.join(artifactsDir, path.basename(apiPath));
    if (fs.existsSync(src)) {
      const safeName = path.basename(friendlyName);
      fs.copyFileSync(src, path.join(outDir, safeName));
    }
  }
}

function sanitizeArtifactName(name) {
  return String(name).replace(/[:/\\?"<>|*]/g, "-");
}

async function executeSingleRun({
  api,
  accessToken,
  body,
  targetOutDir,
  fetchImpl,
  pollIntervalMs,
  pollTimeoutMs,
  sleepImpl = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  jitterFn = Math.random,
  maxCapacityRetries = 5,
}) {
  fs.mkdirSync(targetOutDir, { recursive: true });
  for (let attempt = 0; ; attempt++) {
    let runId;
    let scenarioName;
    let consoleInput;
    let runResult;
    try {
      ({ runId, scenarioName, consoleInput } = await submitRun({ api, accessToken, body, fetchImpl }));
      runResult = await pollRun({
        api,
        accessToken,
        runId,
        fetchImpl,
        pollIntervalMs,
        pollTimeoutMs,
      });
    } catch (err) {
      if (err?.retryAfterMs != null && attempt < maxCapacityRetries) {
        const waitMs = err.retryAfterMs + Math.round(jitterFn() * 3000);
        console.log(
          `[virtmcu-ci] engine at capacity, retrying in ${(waitMs / 1000).toFixed(1)}s (attempt ${attempt + 1}/${maxCapacityRetries})`,
        );
        await sleepImpl(waitMs);
        continue;
      }
      throw err;
    }

    const capacityRetryMs = parseCapacityRetryMsFromResult(runResult);
    if (capacityRetryMs !== null && attempt < maxCapacityRetries) {
      const waitMs = capacityRetryMs + Math.round(jitterFn() * 3000);
      console.log(
        `[virtmcu-ci] engine at capacity (${runResult.error || "AtCapacity"}), retrying in ${(waitMs / 1000).toFixed(1)}s (attempt ${attempt + 1}/${maxCapacityRetries})`,
      );
      await sleepImpl(waitMs);
      continue;
    }

    const outcome = runResult.outcome || runResult.result?.outcome || "unknown";
    const exitCode = typeof runResult.exit_code === "number"
      ? runResult.exit_code
      : typeof runResult.result?.exit_code === "number"
      ? runResult.result.exit_code
      : outcome === "pass"
      ? 0
      : 1;

    await downloadArtifacts({ api, accessToken, runResult, outDir: targetOutDir, fetchImpl });

    return {
      runId,
      scenarioName,
      consoleInput,
      runResult,
      outcome,
      exitCode,
      consoles: runResult.result?.console || runResult.console || {},
      finalVtimeNs: runResult.result?.final_vtime_ns || runResult.final_vtime_ns || 0,
      fault: runResult.result?.fault || runResult.fault || null,
      artifactList: runResult.result?.artifacts || runResult.artifacts || [],
    };
  }
}

export async function runCase({
  env = process.env,
  fetchImpl = fetch,
  output,
  pollIntervalMs = 1000,
  pollTimeoutMs = 300000,
  sleepImpl = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  jitterFn = Math.random,
  maxCapacityRetries = 5,
}) {
  const api = readInput(env, "api", "VIRTMCU_API");
  if (!api) throw new Error("INPUT_API or VIRTMCU_API is required");

  const accessToken = readInput(env, "access-token", "VIRTMCU_ACCESS_TOKEN");
  if (!accessToken) throw new Error("INPUT_ACCESS-TOKEN or VIRTMCU_ACCESS_TOKEN is required");

  const pollTimeoutEnv = readInput(env, "poll-timeout-ms", "VIRTMCU_POLL_TIMEOUT_MS");
  if (pollTimeoutEnv) {
    const parsed = parseInt(pollTimeoutEnv, 10);
    if (!Number.isNaN(parsed) && parsed > 0) {
      pollTimeoutMs = parsed;
    }
  }

  const runsRaw = readInput(env, "runs", "VIRTMCU_RUNS");
  const runs = runsRaw ? parseInt(runsRaw, 10) : 1;
  if (Number.isNaN(runs) || runs < 1) {
    throw new Error(`runs must be >= 1, got ${JSON.stringify(runsRaw)}`);
  }

  const verifyDetRaw = readInput(env, "verify-determinism", "VIRTMCU_VERIFY_DETERMINISM");
  const verifyDeterminism = verifyDetRaw !== undefined
    ? verifyDetRaw === "true" || verifyDetRaw === "1"
    : runs > 1;
  if (verifyDeterminism && runs < 2) {
    throw new Error("verify-determinism requires runs >= 2");
  }

  const assertPcapRaw = readInput(env, "assert-pcap-frames", "VIRTMCU_ASSERT_PCAP_FRAMES");
  const assertPcapFrames = assertPcapRaw !== undefined ? parseInt(assertPcapRaw, 10) : null;
  if (assertPcapFrames !== null && (Number.isNaN(assertPcapFrames) || assertPcapFrames < 0)) {
    throw new Error(`assert-pcap-frames must be >= 0, got ${JSON.stringify(assertPcapRaw)}`);
  }

  const portalUrl = readInput(env, "portal-url", "VIRTMCU_PORTAL_URL") ?? "https://virtmcu.com";

  const { plan, firmwareRoot } = resolveRunSpec(env);
  const body = buildRunBody(plan, firmwareRoot);

  const outDir = readInput(env, "out-dir", "VIRTMCU_OUT_DIR") ?? "out";
  fs.mkdirSync(outDir, { recursive: true });

  const runDirs = runs === 1
    ? [outDir]
    : Array.from({ length: runs }, (_, i) => path.join(outDir, `run${i + 1}`));

  const results = [];
  let failedRun = null;
  for (let i = 0; i < runs; i++) {
    const res = await executeSingleRun({
      api,
      accessToken,
      body,
      targetOutDir: runDirs[i],
      fetchImpl,
      pollIntervalMs,
      pollTimeoutMs,
      sleepImpl,
      jitterFn,
      maxCapacityRetries,
    });
    results.push(res);
    if (res.outcome !== "pass" || res.exitCode !== 0) {
      failedRun = { index: i, res };
      break;
    }
  }

  const primaryIdx = failedRun ? failedRun.index : 0;
  const primary = results[primaryIdx];
  if (runs > 1) {
    // Mirror primary run files to top-level outDir so artifact uploaders and downstream tools find them directly.
    for (const entry of fs.readdirSync(runDirs[primaryIdx], { withFileTypes: true })) {
      const src = path.join(runDirs[primaryIdx], entry.name);
      const dst = path.join(outDir, entry.name);
      if (entry.isDirectory()) {
        fs.cpSync(src, dst, { recursive: true });
      } else {
        fs.copyFileSync(src, dst);
      }
    }
  }

  let determinismInfo = null;
  if (!failedRun && verifyDeterminism) {
    let checkedAny = false;
    let primarySha = null;
    for (const artName of ["sim.pcap", "console.jsonl"]) {
      const artPaths = runDirs.map((d) => resolveArtifactFile(d, artName));
      const presentCount = artPaths.filter(Boolean).length;
      if (presentCount === 0) continue;
      if (presentCount !== artPaths.length) {
        throw new Error(`verify-determinism: ${artName} missing in some run outputs`);
      }
      checkedAny = true;
      const hashes = artPaths.map((p) =>
        crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex")
      );
      for (let i = 1; i < hashes.length; i++) {
        if (hashes[i] !== hashes[0]) {
          throw new Error(
            `determinism mismatch in ${artName}: run1=${hashes[0]} != run${i + 1}=${hashes[i]}`
          );
        }
      }
      if (artName === "sim.pcap" || primarySha === null) {
        primarySha = hashes[0];
      }
    }
    if (!checkedAny) {
      throw new Error("verify-determinism: neither sim.pcap nor console.jsonl found in run outputs");
    }
    determinismInfo = { runs, sha256: primarySha };
    if (output?.set) {
      output.set("determinism-sha256", primarySha);
    }
  }

  let pcapFrames = null;
  const primaryPcap = resolveArtifactFile(outDir, "sim.pcap");
  if (primaryPcap) {
    if (!failedRun && assertPcapFrames !== null) {
      pcapFrames = parsePcapFrameCount(fs.readFileSync(primaryPcap));
    } else {
      try {
        pcapFrames = parsePcapFrameCount(fs.readFileSync(primaryPcap));
      } catch (_) {}
    }
    if (pcapFrames !== null && output?.set) {
      output.set("pcap-frames", String(pcapFrames));
    }
  }
  if (!failedRun && assertPcapFrames !== null) {
    if (pcapFrames === null) {
      throw new Error(`assert-pcap-frames=${assertPcapFrames} required sim.pcap, but none was produced`);
    }
    if (pcapFrames < assertPcapFrames) {
      throw new Error(`assert-pcap-frames failed: got ${pcapFrames} frame(s), expected >= ${assertPcapFrames}`);
    }
  }

  const worldRef = plan.world || (plan.world_path ? path.basename(plan.world_path, ".usda") : primary.scenarioName || plan.name);
  const replayParams = new URLSearchParams();
  if (worldRef) replayParams.set("world", worldRef);
  if (env.GITHUB_REPOSITORY) replayParams.set("gh_repo", env.GITHUB_REPOSITORY);
  if (env.GITHUB_RUN_ID) replayParams.set("gh_run", env.GITHUB_RUN_ID);
  if (primary.runId) replayParams.set("run_id", primary.runId);
  const replayUrl = `${portalUrl.replace(/\/+$/, "")}/replay?${replayParams.toString()}`;

  if (portalUrl && accessToken && primary.runId) {
    try {
      const runJsonPath = path.join(outDir, "run.json");
      const runJsonPayload = fs.existsSync(runJsonPath)
        ? JSON.parse(fs.readFileSync(runJsonPath, "utf8"))
        : { outcome: primary.outcome, exit_code: primary.exitCode, final_vtime_ns: primary.finalVtimeNs };
      const regRes = await fetchImpl(`${portalUrl.replace(/\/+$/, "")}/api/ci-runs`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          runId: primary.runId,
          world: worldRef,
          scenario: primary.scenarioName || plan.name || "",
          ghRepo: env.GITHUB_REPOSITORY || "",
          ghRun: env.GITHUB_RUN_ID || "",
          ghSha: env.GITHUB_SHA || "",
          outcome: primary.outcome,
          runJson: runJsonPayload,
          consoleJson: primary.consoles || {},
        }),
      });
      if (regRes.ok) {
        const regData = await regRes.json();
        const visLabel = regData.isPublic ? "public (any signed-in user)" : "private (owner only)";
        console.log(`[virtmcu-ci] recorded session saved [${visLabel}]: ${replayUrl}`);
      } else {
        console.warn(`[virtmcu-ci] warning: portal run registration returned HTTP ${regRes.status}`);
      }
    } catch (err) {
      console.warn(`[virtmcu-ci] warning: failed to register CI run on portal: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  if (output?.set) {
    output.set("run-name", sanitizeArtifactName(primary.scenarioName || plan.name));
    output.set("run-id", primary.runId);
    output.set("outcome", primary.outcome);
    output.set("exit-code", primary.exitCode);
    output.set("replay-url", replayUrl);
  }

  let combinedConsole = "";
  for (const [node, text] of Object.entries(primary.consoles)) {
    combinedConsole += `[node ${node}]:\n${text}\n`;
  }

  const junitXml = formatJunit({
    outcome: primary.outcome,
    exitCode: primary.exitCode,
    consoleText: combinedConsole,
    finalVtimeNs: primary.finalVtimeNs,
    fault: primary.fault,
  });
  fs.writeFileSync(path.join(outDir, "junit.xml"), junitXml);

  let tsharkCommand = null;
  const keyFile = wiresharkKeyFile(primary.consoleInput ?? plan.console_input);
  if (keyFile !== null) {
    fs.writeFileSync(path.join(outDir, WIRESHARK_UAT_NAME), keyFile);
    const pcap = primaryPcap ? path.relative(outDir, primaryPcap) : "sim.pcap";
    tsharkCommand = `tshark -o "uat:ieee802154_keys:${WIRESHARK_UAT_NAME}" -o wpan.802154_fcs_ok:FALSE -r ${pcap} -Y mle`;
  }

  const topologyMermaid = parseWorldTopologyMermaid(plan.world_usda);

  const summaryMd = formatSummary({
    outcome: primary.outcome,
    exitCode: primary.exitCode,
    finalVtimeNs: primary.finalVtimeNs,
    fault: primary.fault,
    artifacts: primary.artifactList,
    tsharkCommand,
    replayUrl,
    determinism: determinismInfo,
    pcapFrames,
    topologyMermaid,
    consoleSummary: primary.consoles,
  });
  fs.writeFileSync(path.join(outDir, "summary.md"), summaryMd);

  const stepSummaryFile = env.GITHUB_STEP_SUMMARY;
  if (stepSummaryFile) {
    try {
      fs.appendFileSync(stepSummaryFile, summaryMd + "\n");
    } catch (_) {}
  }

  if (failedRun) {
    const err = new Error(`Simulation failed${runs > 1 ? ` (run ${failedRun.index + 1}/${runs})` : ""}: outcome=${failedRun.res.outcome} (exit ${failedRun.res.exitCode})`);
    err.exitCode = failedRun.res.exitCode || 1;
    throw err;
  }

  return 0;
}

const isMain = process.argv[1] && (
  import.meta.url === pathToFileURL(process.argv[1]).href ||
  import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href
);
if (isMain) {
  const outputSink = {
    set: (k, v) => {
      const outputFile = process.env.GITHUB_OUTPUT;
      if (outputFile) {
        fs.appendFileSync(outputFile, `${k}=${v}\n`);
      }
    },
  };

  runCase({ env: process.env, output: outputSink })
    .then((code) => {
      process.exit(code);
    })
    .catch((err) => {
      console.error(err.message);
      process.exit(err.exitCode || 1);
    });
}
