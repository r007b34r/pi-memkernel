import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Type } from "typebox";
import { Check } from "typebox/value";

const days = Type.Optional(Type.Integer({ minimum: 1, maximum: 3650 }));
const prefixes = Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 64 }), { maxItems: 32 }));
const strict = { additionalProperties: false };
const schema = Type.Object({
  backend: Type.Optional(Type.Union([Type.Literal("local"), Type.Literal("service")])),
  policy: Type.Optional(Type.Union([Type.Literal("manual"), Type.Literal("curated"), Type.Literal("automatic")])),
  recall: Type.Optional(Type.Object({
    maxItems: Type.Optional(Type.Integer({ minimum: 1, maximum: 20 })),
    minScore: Type.Optional(Type.Number({ minimum: 0, maximum: 1 })),
  }, strict)),
  retention: Type.Optional(Type.Object({ userDays: days, toolDays: days }, strict)),
  privacy: Type.Optional(Type.Object({
    filterSecrets: Type.Optional(Type.Literal(true)),
    captureAssistant: Type.Optional(Type.Boolean()),
    captureToolOutput: Type.Optional(Type.Boolean()),
  }, strict)),
  isolation: Type.Optional(Type.Object({
    homeDirectory: Type.Optional(Type.Union([Type.Literal("manual"), Type.Literal("inherit")])),
  }, strict)),
  maxFactLength: Type.Optional(Type.Integer({ minimum: 16, maximum: 2000 })),
  rememberPrefixes: prefixes,
  preferencePrefixes: prefixes,
}, strict);

export function parseOptions(value: unknown) {
  if (!Check(schema, value)) throw new Error("Invalid memkernel configuration; check the options and ranges in README.md");
  const policy = value.policy ?? "curated";
  if (policy === "automatic" && value.backend !== "service") throw new Error("automatic requires explicit backend: service");
  if (policy !== "automatic" && (value.privacy?.captureAssistant || value.privacy?.captureToolOutput)) {
    throw new Error("Assistant and tool capture require automatic policy");
  }
  return {
    backend: value.backend, policy,
    maxItems: value.recall?.maxItems ?? 3, minScore: value.recall?.minScore ?? 0.7,
    userDays: value.retention?.userDays ?? 180, toolDays: value.retention?.toolDays ?? 7,
    captureAssistant: value.privacy?.captureAssistant ?? false,
    captureToolOutput: value.privacy?.captureToolOutput ?? false,
    homeManual: value.isolation?.homeDirectory !== "inherit",
    maxFactLength: value.maxFactLength ?? 400,
    rememberPrefixes: value.rememberPrefixes ?? ["remember", "请你记住", "请记住", "记住", "请记下", "记下", "牢记"],
    preferencePrefixes: value.preferencePrefixes ?? ["I prefer", "always", "以后都", "我偏好", "我习惯"],
  };
}
export type Options = ReturnType<typeof parseOptions>;

// Project settings must not be able to enable forwarding conversations to an extraction service.
export function userOptions() {
  const dir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
  let text: string;
  try { text = readFileSync(join(dir, "settings.json"), "utf8"); }
  catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return parseOptions({});
    throw err;
  }
  let config;
  try { config = JSON.parse(text); }
  catch { throw new Error("Cannot parse Pi settings.json"); }
  return parseOptions(config.memkernel ?? {});
}
