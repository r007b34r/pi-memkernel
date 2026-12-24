// Extraction pipeline tests against a local HTTP chat server: provenance, calendar anchors,
// JSON errors, trust-safe supersede and LLM consolidation.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  applyFacts,
  calendarAnchorOk,
  consolidateWithLlm,
  extractFromTurn,
  hasLiteralProvenance,
  parseFacts,
} from "../src/kernel/extract";
import { MemStore } from "../src/kernel/store";

let server: ReturnType<typeof Bun.serve>;
let base = "";
let mode: "facts" | "badjson" | "merge" = "facts";

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const body = (await req.json()) as { messages?: Array<{ content?: string }> };
      const prompt = body.messages?.[0]?.content ?? "";
      if (mode === "badjson") return Response.json({ choices: [{ message: { content: "not json at all" } }] });
      if (mode === "merge" || prompt.includes("Merge these memories")) {
        return Response.json({ choices: [{ message: { content: '{"text":"staging 端口是 7443（合并）"}' } }] });
      }
      return Response.json({
        choices: [
          {
            message: {
              content: JSON.stringify({
                facts: [
                  { op: "add", text: "staging 端口是 7443", tier: "core" },
                  { op: "add", text: "端口 9999 也是 staging", tier: "core" },
                  { op: "add", text: "2099 年迁移到新机房", tier: "event" },
                ],
              }),
            },
          },
        ],
      });
    },
  });
  base = `http://127.0.0.1:${server.port}/v1`;
});

afterAll(() => {
  server.stop(true);
});

describe("provenance checks", () => {
  test("invented port is rejected, source port is kept", () => {
    const source = "the staging port is 7443";
    expect(hasLiteralProvenance("staging 端口是 7443", source)).toBe(true);
    expect(hasLiteralProvenance("端口 9999 也是 staging", source)).toBe(false);
  });

  test("invented path is rejected", () => {
    const source = "config lives in configs/default.json";
    expect(hasLiteralProvenance("config is configs/default.json", source)).toBe(true);
    expect(hasLiteralProvenance("config is configs/other.json", source)).toBe(false);
  });

  test("year must stay within five years of the context", () => {
    expect(calendarAnchorOk("迁移在 2027 年完成", 2026)).toBe(true);
    expect(calendarAnchorOk("迁移在 2099 年完成", 2026)).toBe(false);
  });
});

describe("parseFacts", () => {
  test("rejects replies without JSON", () => {
    expect(() => parseFacts("nope")).toThrow();
    expect(() => parseFacts('{"x":1}')).toThrow();
  });

  test("accepts full-width quotes from chat models", () => {
    const facts = parseFacts("{“facts”:[{“op”:“add”,“text”:“staging 端口是 7443”}]}");
    expect(facts.length).toBe(1);
    expect(facts[0].text).toContain("7443");
  });

  test("caps the number of facts", () => {
    const facts = parseFacts(
      JSON.stringify({ facts: Array.from({ length: 5 }, (_, i) => ({ op: "add", text: `fact ${i}` })) }),
      2,
    );
    expect(facts.length).toBe(2);
  });
});

describe("extractFromTurn", () => {
  test("keeps valid facts and drops fabricated port and far-future year", async () => {
    mode = "facts";
    const result = await extractFromTurn(
      { url: base, model: "stub" },
      { user: "the staging port is 7443", assistant: "noted" },
      [],
      2026,
    );
    expect(result.error).toBeUndefined();
    expect(result.facts.length).toBe(1);
    expect(result.facts[0].text).toContain("7443");
    expect(result.dropped).toBe(2);
  });

  test("invalid JSON is reported as an error, not thrown", async () => {
    mode = "badjson";
    const result = await extractFromTurn(
      { url: base, model: "stub" },
      { user: "hello", assistant: "hi" },
      [],
      2026,
    );
    expect(result.facts).toEqual([]);
    expect(result.error).toContain("JSON");
    mode = "facts";
  });
});

describe("applyFacts", () => {
  test("U facts apply and T facts cannot supersede them", () => {
    const store = new MemStore({ capacityBytes: 32 * 1024 });
    store.put({ text: "staging 端口是 7443", src: "U", tier: "core" });
    const applied = applyFacts(
      store,
      [{ op: "supersede", text: "staging 端口是 9999", replaces: "staging 端口是 7443", tier: "core" }],
      "T",
      "tool",
      "staging 端口是 7443",
    );
    expect(applied).toBe(0);
    expect(store.items().some((it) => it.src === "U" && it.text.includes("7443"))).toBe(true);
  });

  test("a valid U fact is added", () => {
    const store = new MemStore({ capacityBytes: 32 * 1024 });
    const applied = applyFacts(
      store,
      [{ op: "add", text: "staging 端口是 7443", tier: "core" }],
      "U",
      "user",
      "the staging port is 7443",
    );
    expect(applied).toBe(1);
    expect(store.count()).toBe(1);
  });
});

describe("entities from extraction", () => {
  test("parsed entities create entity edges on the stored fact", () => {
    const facts = parseFacts(JSON.stringify({ facts: [{ op: "add", text: "staging 端口是 7443", tier: "core", entities: ["staging", "svc-auth"] }] }));
    expect(facts[0].entities).toEqual(["staging", "svc-auth"]);
    const store = new MemStore({ capacityBytes: 32 * 1024 });
    applyFacts(store, facts, "U", "user", "staging 端口是 7443");
    const item = store.items()[0];
    expect(store.entitiesOf(item.id)).toContain("staging");
    store.verifyInvariants();
  });
});

describe("LLM consolidation", () => {
  test("merges a near-duplicate cluster into one item", async () => {
    mode = "merge";
    const store = new MemStore({ capacityBytes: 32 * 1024 });
    store.put({ text: "staging 端口是 7443", src: "U", tier: "core" });
    store.put({ text: "staging 端口是 7443。", src: "U", tier: "core" });
    const merged = await consolidateWithLlm({ url: base, model: "stub" }, store, 0.85);
    expect(merged).toBe(1);
    expect(store.count()).toBe(1);
    expect(store.items()[0].text).toContain("合并");
  });
});
