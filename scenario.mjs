// virtmcu-scenario.toml compiler: TOML -> schema validation -> run plan (see scenario.schema.json).
import fs from "node:fs";
import { parse } from "./smol-toml.cjs";

const SCHEMA_PATH = new URL("./scenario.schema.json", import.meta.url);
const SCHEMA = JSON.parse(fs.readFileSync(SCHEMA_PATH, "utf8"));

const SUPPORTED_KEYWORDS = new Set([
  "$schema",
  "type",
  "properties",
  "required",
  "additionalProperties",
  "propertyNames",
  "items",
]);

const isRecord = (v) => typeof v === "object" && v !== null && !Array.isArray(v);

const TYPE_CHECKS = {
  object: isRecord,
  array: Array.isArray,
  string: (v) => typeof v === "string",
  integer: Number.isInteger,
};

// Validates value against the declared Draft-07 subset; any other keyword throws, so the schema can
// never declare a constraint nothing enforces.
export function validateAgainstSchema(schema, value, path = "") {
  for (const k of Object.keys(schema)) {
    if (!SUPPORTED_KEYWORDS.has(k)) {
      throw new Error(`scenario.schema.json uses unsupported keyword ${k}`);
    }
  }

  if (schema.type !== undefined) {
    const check = TYPE_CHECKS[schema.type];
    if (!check) {
      throw new Error(`scenario.schema.json uses unsupported type ${schema.type}`);
    }
    if (!check(value)) {
      throw new Error(`${path || "root"}: expected ${schema.type}`);
    }
  }

  if (schema.required && isRecord(value)) {
    for (const key of schema.required) {
      if (!Object.prototype.hasOwnProperty.call(value, key)) {
        const propPath = path ? `${path}.${key}` : key;
        throw new Error(`${propPath}: required property missing`);
      }
    }
  }

  if (isRecord(value)) {
    for (const k of Object.keys(schema.propertyNames ?? {})) {
      if (k !== "pattern") throw new Error(`scenario.schema.json uses unsupported keyword propertyNames.${k}`);
    }
    for (const key of Object.keys(value)) {
      if (schema.propertyNames && !new RegExp(schema.propertyNames.pattern, "u").test(key)) {
        throw new Error(`${path || "root"}: key '${key}' does not match ${schema.propertyNames.pattern}`);
      }
    }

    const declaredProps = new Set(Object.keys(schema.properties || {}));
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) {
        if (!declaredProps.has(key)) {
          const loc = path ? `${path}.${key}` : key;
          throw new Error(`${loc}: unexpected property '${key}'`);
        }
      }
    } else if (typeof schema.additionalProperties === "object" && schema.additionalProperties !== null) {
      for (const key of Object.keys(value)) {
        if (!declaredProps.has(key)) {
          const subPath = path ? `${path}.${key}` : key;
          validateAgainstSchema(schema.additionalProperties, value[key], subPath);
        }
      }
    }

    if (schema.properties) {
      for (const key of Object.keys(schema.properties)) {
        if (Object.prototype.hasOwnProperty.call(value, key)) {
          const subPath = path ? `${path}.${key}` : key;
          validateAgainstSchema(schema.properties[key], value[key], subPath);
        }
      }
    }
  }

  if (Array.isArray(value) && schema.items) {
    for (let i = 0; i < value.length; i++) {
      const itemPath = `${path}[${i}]`;
      validateAgainstSchema(schema.items, value[i], itemPath);
    }
  }
}

// Compiles virtmcu-scenario.toml text into a run plan (firmware paths as written; no filesystem access).
export function compileScenario(tomlText, schema = SCHEMA) {
  const parsed = parse(tomlText);
  validateAgainstSchema(schema, parsed);

  const declaredNodes = new Set(Object.keys(parsed.nodes || {}));
  const console_input = [];

  if (parsed.steps) {
    for (let i = 0; i < parsed.steps.length; i++) {
      const step = parsed.steps[i];
      if (!declaredNodes.has(String(step.node))) {
        throw new Error(`step ${i} targets node ${step.node} which is not declared in [nodes]`);
      }

      const hasLine = step.line !== undefined;
      const hasData = step.data !== undefined;
      if (hasLine === hasData) {
        throw new Error(`step ${i} must declare exactly one of line or data`);
      }

      const data = hasLine ? `${step.line}\n` : step.data;
      console_input.push({
        node: step.node,
        delivery_vtime_ms: step.delivery_vtime_ms,
        data,
      });
    }
  }

  const plan = {
    name: parsed.scenario.name,
    world: parsed.scenario.world,
    firmware: { ...parsed.nodes },
    timeout_vtime_ms: parsed.scenario.timeout_vtime_ms,
    console_input,
  };

  if (parsed.scenario.pass_regex !== undefined) {
    plan.pass_regex = parsed.scenario.pass_regex;
  }
  if (parsed.scenario.fail_regex !== undefined) {
    plan.fail_regex = parsed.scenario.fail_regex;
  }
  if (parsed.scenario.quantum_ns !== undefined) {
    plan.quantum_ns = parsed.scenario.quantum_ns;
  }

  return plan;
}
