import { describe, expect, it, vi } from "vitest";
import { createSchema, field, type SchemaOptions } from "../src/index.js";

const base = { version: "1.0.0", identity: "exact", unknownFields: "reject" } as const;
const configured = (limits: unknown) => ({ ...base, strictValidationLimits: limits }) as SchemaOptions;
const payload = (values: unknown[]) => ({ type: "bounded", version: "1.0.0", values });

describe("explicit strict validation budgets", () => {
  it("preserves default budgets and validates all30000 actual IDs when configured", () => {
    const shape = { values: field.array(field.string().min(1)) };
    const ids = Array.from({ length: 30000 }, (_, i) => `spell-${i}`);
    expect(createSchema(shape, "bounded", base).validate(payload(ids)).valid).toBe(false);
    const schema = createSchema(shape, "bounded", configured({ maxNodes: 40000, maxDepth: 256 }));
    const result = schema.validate(payload(ids));
    expect(result.valid).toBe(true);
    expect(result.value?.values).toEqual(ids);
    expect(schema.validate(payload([...ids.slice(0, -1), ""])).valid).toBe(false);
    expect(schema.validate(payload([...ids.slice(0, -1), 3])).valid).toBe(false);
  });

  it("checks every one of4096 records including malformed/unknown fields at the tail", () => {
    const schema = createSchema({ values: field.array(field.object({ id: field.string().min(1), visible: field.boolean(), distance: field.number() })) }, "bounded", configured({ maxNodes: 40000, maxDepth: 256 }));
    const values = Array.from({ length: 4096 }, (_, i) => ({ id: `target-${i}`, visible: true, distance: i }));
    expect(schema.validate(payload(values)).value?.values).toEqual(values);
    expect(schema.validate(payload([...values.slice(0, -1), { ...values.at(-1), unknown: true }])).valid).toBe(false);
    expect(schema.validate(payload([...values.slice(0, -1), { ...values.at(-1), visible: "true" }])).valid).toBe(false);
  });

  it("honours exact node/depth boundaries before field hooks and never truncates", () => {
    const hook = vi.fn(() => true);
    const shape = { values: field.array(field.number()).validator(hook) };
    expect(createSchema(shape, "bounded", configured({ maxNodes: 6, maxDepth: 1 })).validate(payload([1])).valid).toBe(true);
    hook.mockClear();
    const small = createSchema(shape, "bounded", configured({ maxNodes: 5, maxDepth: 1 }));
    expect(small.validate(payload([1]))).toMatchObject({ valid: false, issues: [{ code: "validation_complexity_limit" }] });
    expect(hook).not.toHaveBeenCalled();
    const nested = { values: field.array(field.object({ id: field.number() })) };
    expect(createSchema(nested, "bounded", configured({ maxNodes: 20, maxDepth: 1 })).validate(payload([{ id: 1 }])).valid).toBe(false);
    expect(createSchema(nested, "bounded", configured({ maxNodes: 20, maxDepth: 2 })).validate(payload([{ id: 1 }])).valid).toBe(true);
  });

  it("rejects malformed configuration without coercion or accessor execution", () => {
    const limits = { maxNodes: 40000, maxDepth: 256 };
    const getter = vi.fn(() => 40000);
    const accessed = { maxDepth: 256 };
    Object.defineProperty(accessed, "maxNodes", { enumerable: true, get: getter });
    const hidden = { maxDepth: 256 };
    Object.defineProperty(hidden, "maxNodes", { enumerable: false, value: 40000 });
    const inherited = Object.assign(Object.create({ marker: true }), limits);
    for (const invalid of [null, [], {}, { maxNodes: 1 }, { ...limits, extra: 1 }, { ...limits, [Symbol("extra")]: 1 }, accessed, hidden, inherited,
      ...[0, -1, 1.2, NaN, Infinity, "40000", 1000001].map(maxNodes => ({ ...limits, maxNodes })),
      ...[0, -1, 1.2, NaN, Infinity, "256", 257].map(maxDepth => ({ ...limits, maxDepth }))]) {
      expect(() => createSchema({ values: field.array(field.number()) }, "bounded", configured(invalid))).toThrow("invalid-strict-validation-limits");
    }
    expect(getter).not.toHaveBeenCalled();
    expect(() => createSchema({}, "bounded", configured({ maxNodes: 1000000, maxDepth: 256 }))).not.toThrow();
  });

  it("copies settings while allowing independent instances and unchanged strip mode", () => {
    const limits = { maxNodes: 6, maxDepth: 1 };
    const shape = { values: field.array(field.number()) };
    const schema = createSchema(shape, "bounded", configured(limits));
    limits.maxNodes = 40000;
    expect(Object.isFrozen(limits)).toBe(false);
    expect(schema.validate(payload([1, 2])).valid).toBe(false);
    expect(createSchema(shape, "bounded", configured(limits)).validate(payload([1, 2])).valid).toBe(true);
    expect(createSchema(shape, "bounded", { ...configured({ maxNodes: 1, maxDepth: 1 }), unknownFields: "strip" }).validate({ ...payload([1]), ignored: true }).valid).toBe(true);
  });

  it("retains strict array/reference/prototype/getter rejection at increased budgets", () => {
    const hook = vi.fn(() => true);
    const schema = createSchema({ values: field.array(field.object({ id: field.number() })).validator(hook) }, "bounded", configured({ maxNodes: 40000, maxDepth: 256 }));
    const getter = vi.fn(() => 1), accessed = {};
    Object.defineProperty(accessed, "id", { enumerable: true, get: getter });
    const shared = { id: 1 }, cyclic: Record<string, unknown> = { id: 1 };
    cyclic.loop = cyclic;
    const decorated = Object.assign([{ id: 1 }], { extra: true });
    for (const values of [new Array(2), decorated, [shared, shared], [cyclic], [accessed], [Object.assign(Object.create({ inherited: true }), { id: 1 })]]) {
      expect(schema.validate(payload(values)).valid).toBe(false);
    }
    expect(getter).not.toHaveBeenCalled();
    expect(hook).not.toHaveBeenCalled();
    expect(schema.validate({ ...payload([{ id: 1 }]), type: "wrong" }).valid).toBe(false);
  });
});
