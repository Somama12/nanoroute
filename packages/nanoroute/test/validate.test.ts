import { describe, expect, it } from "vitest";
import { AttemptError, buildPrompt, checkSchema, matchLabel, parseJsonLoose, parseTaskRequest } from "../src/index.js";

describe("matchLabel", () => {
  const labels = ["work", "personal", "follow-up"];
  it.each([
    ["work", "work"],
    ["  Work.  ", "work"],
    ['"personal"', "personal"],
    ["Label: follow-up", "follow-up"],
    ["This is personal.", "personal"],
  ])("maps %j to %j", (raw, expected) => {
    expect(matchLabel(raw, labels)).toBe(expected);
  });

  it.each(["work or personal", "unknown", "", `${"a ".repeat(60)}work`])("rejects %j", (raw) => {
    expect(() => matchLabel(raw, labels)).toThrow(AttemptError);
  });

  it("does not match a label inside a longer word", () => {
    expect(() => matchLabel("networking", ["work", "fun"])).toThrow(AttemptError);
  });
});

describe("parseJsonLoose", () => {
  it("parses plain, fenced, and wrapped JSON", () => {
    expect(parseJsonLoose('{"a":1}')).toEqual({ a: 1 });
    expect(parseJsonLoose('```json\n{"a":1}\n```')).toEqual({ a: 1 });
    expect(parseJsonLoose('Here you go: {"a":[1,2]} hope that helps')).toEqual({ a: [1, 2] });
    expect(parseJsonLoose("[1,2]")).toEqual([1, 2]);
  });
  it("rejects non-JSON", () => {
    expect(() => parseJsonLoose("no json here")).toThrow(AttemptError);
  });
});

describe("checkSchema", () => {
  const schema = {
    type: "object" as const,
    properties: {
      name: { type: "string" as const },
      age: { type: "integer" as const },
      tags: { type: "array" as const, items: { type: "string" as const } },
      kind: { enum: ["a", "b"] },
      note: { type: "string" as const },
    },
    required: ["name", "age"],
  };
  it("accepts valid values and null for optional fields", () => {
    expect(checkSchema({ name: "x", age: 3, tags: ["t"], kind: "a", note: null }, schema, "$")).toEqual([]);
  });
  it("reports problems with paths", () => {
    const problems = checkSchema({ name: 1, age: 2.5, tags: [1], kind: "z" }, schema, "$");
    expect(problems).toEqual(
      expect.arrayContaining([
        "$.name must be a string",
        "$.age must be an integer",
        "$.tags[0] must be a string",
        '$.kind must be one of ["a","b"]',
      ]),
    );
  });
  it("requires required fields and honors additionalProperties: false", () => {
    expect(checkSchema({}, schema, "$")).toEqual(["$.name is required", "$.age is required"]);
    expect(
      checkSchema(
        { a: 1, b: 2 },
        { type: "object", properties: { a: { type: "number" } }, additionalProperties: false },
        "$",
      ),
    ).toEqual(["$.b is not allowed"]);
  });
});

describe("parseTaskRequest", () => {
  it("accepts and cleans valid requests", () => {
    expect(parseTaskRequest({ task: "summarize", input: "x", options: { length: "short", junk: 1 } })).toEqual({
      task: "summarize",
      input: "x",
      options: { length: "short", format: undefined, context: undefined },
    });
  });
  it.each([
    [null, /JSON object/],
    [{ task: "hack", input: "x" }, /task/],
    [{ task: "summarize", input: "" }, /input/],
    [{ task: "summarize", input: "x", options: { length: "huge" } }, /options.length/],
    [{ task: "classify", input: "x", options: { labels: ["only-one"] } }, /labels/],
    [{ task: "classify", input: "x", options: { labels: ["a", "a"] } }, /unique/],
    [{ task: "extract", input: "x", options: {} }, /schema/],
  ])("rejects %j", (body, message) => {
    expect(() => parseTaskRequest(body)).toThrow(message);
  });
});

describe("buildPrompt", () => {
  it("includes labels, schema, and context where relevant", () => {
    expect(buildPrompt({ task: "classify", input: "t", options: { labels: ["a", "b"] } }).user).toContain("- a\n- b");
    expect(buildPrompt({ task: "extract", input: "t", options: { schema: { type: "object" } } }).user).toContain(
      '{"type":"object"}',
    );
    expect(buildPrompt({ task: "summarize", input: "t", options: { context: "An email" } }).user).toMatch(
      /^Context: An email/,
    );
    expect(
      buildPrompt({ task: "summarize", input: "t", options: { format: "bullets", length: "short" } }).user,
    ).toContain("3 concise bullet points");
  });
});
