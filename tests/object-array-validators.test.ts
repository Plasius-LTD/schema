import { describe, expect, it, vi } from "vitest";
import { createSchema, field } from "../src/index.js";

function withinBounds(value: unknown): boolean {
  return value !== null && typeof value === "object" && "minimum" in value && "amount" in value
    && typeof value.minimum === "number" && typeof value.amount === "number" && value.amount >= value.minimum;
}

describe("declared object-array member validators", () => {
  it("checks cross-field bounds on every typed member with indexed failures", () => {
    const validate = vi.fn(withinBounds);
    const schema = createSchema({ values: field.array(field.object({
      minimum: field.number(), amount: field.number(),
    }).validator(validate)) }, "ObjectArrayBoundedMembers");
    const result = schema.validate({ values: [{ minimum: 1, amount: 2 }, { minimum: 5, amount: 4 }, { minimum: 2, amount: 3 }] });
    expect(result.valid).toBe(false);
    expect(validate).toHaveBeenCalledTimes(3);
    expect(result.issues).toContainEqual({ path: "values[1]", code: "invalid_value", message: "Invalid value for field: values[1]" });
  });

  it("uses child defaults before the object cross-field check without mutating the input", () => {
    const validate = vi.fn(withinBounds);
    const schema = createSchema({ values: field.array(field.object({
      minimum: field.number().default(3), amount: field.number(),
    }).validator(validate)) }, "ObjectArrayMemberDefaults");
    const input = { values: [{ amount: 2 }] };
    expect(schema.validate(input).valid).toBe(false);
    expect(validate).toHaveBeenCalledExactlyOnceWith({ minimum: 3, amount: 2 });
    expect(input).toEqual({ values: [{ amount: 2 }] });
  });

  it.each([
    { outcome: "An invalid member.", code: "invalid_value", message: "An invalid member." },
    { outcome: { code: "member_bounds", message: "Member exceeds its bound." }, code: "member_bounds", message: "Member exceeds its bound." },
    { outcome: [{ code: "first_problem", message: "First problem." }, { code: "second_problem", message: "Second problem." }], code: "second_problem", message: "Second problem." },
  ])("preserves existing validator issue normalization: $code", ({ outcome, code, message }) => {
    const schema = createSchema({ outer: field.object({ values: field.array(
      field.object({ amount: field.number() }).validator(() => outcome),
    ) }) }, "ObjectArrayMemberIssues" + code);
    const result = schema.validate({ outer: { values: [{ amount: 2 }] } });
    expect(result.valid).toBe(false);
    expect(result.issues).toContainEqual({ path: "outer.values[0]", code, message });
  });

  it("preserves valid object arrays and primitive array validators", () => {
    const validate = vi.fn(() => true);
    const schema = createSchema({ values: field.array(field.object({ amount: field.number() }).validator(validate)),
      tags: field.array(field.string().validator(v => v === "valid")),
    }, "ObjectArrayValidControl");
    expect(schema.validate({ values: [{ amount: 2 }], tags: ["valid"] }).valid).toBe(true);
    expect(validate).toHaveBeenCalledTimes(1);
    expect(schema.validate({ values: [], tags: ["invalid"] }).valid).toBe(false);
  });

  it("retains member shape errors and does not call a cross-field validator with invalid children", () => {
    const validate = vi.fn(() => { throw new Error("Must not receive malformed member"); });
    const schema = createSchema({ values: field.array(field.object({ amount: field.number() }).validator(validate)) }, "ObjectArrayInvalidChildControl");
    const result = schema.validate({ values: [{ amount: "invalid" }] });
    expect(result.valid).toBe(false);
    expect(result.errors?.some(error => error.includes("values[0].amount"))).toBe(true);
    expect(validate).not.toHaveBeenCalled();
    expect(schema.validate({ values: [null] }).valid).toBe(false);
  });
});
