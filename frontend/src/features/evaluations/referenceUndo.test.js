import { expect, it } from "vitest";
import { applyReferenceInverse, referenceInverse } from "./referenceUndo.js";

const text = { id: "total", name: "Total", data_type: "string" };

const number = { id: "total", name: "Total", data_type: "number" };

const supplier = { id: "supplier", name: "Supplier", data_type: "string" };

const saved = {
  definitions: { "total:string": text, "supplier:string": supplier },
  references: { "total:string": { value: "ten" }, "supplier:string": { value: "Fenwick" } },
};

const edited = {
  definitions: { "total:number": number },
  references: { "total:number": { value: 10 } },
};

it("records explicit absence on both sides and reverses every changed identity", () => {
  const inverse = referenceInverse(edited, saved);

  expect(applyReferenceInverse(saved, inverse)).toEqual(edited);
  expect(referenceInverse(saved, structuredClone(saved))).toBeNull();
});

it("leaves a field edited since as it is, and reverses the others", () => {
  const inverse = referenceInverse(edited, saved);

  const since = {
    definitions: saved.definitions,
    references: { ...saved.references, "supplier:string": { value: "Harbour" } },
  };

  expect(applyReferenceInverse(since, inverse)).toEqual({
    definitions: { "supplier:string": supplier, "total:number": number },
    references: { "supplier:string": { value: "Harbour" }, "total:number": { value: 10 } },
  });
});

it("never leaves two versions of a replaced field type", () => {
  const inverse = referenceInverse(edited, saved);
  const since = structuredClone(saved);

  since.references["total:string"] = { value: "eleven" };

  const restored = applyReferenceInverse(since, inverse);

  expect(Object.keys(restored.references).sort()).toEqual(["total:string"]);
  expect(restored.references["total:string"]).toEqual({ value: "eleven" });
});
