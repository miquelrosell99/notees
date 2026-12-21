import { describe, expect, it } from "vitest";

import { newEnvelope } from "@notees/protocol";
import { PropertyValueShapeError, Store, readPropertySlotForVerification, validatePropertySetInput } from "../src/index.js";

const WS = "0192f000-0000-7000-8000-0000000000ff";
const T0 = 1_736_000_000_000;
let logical = 0;

function stamp(offsetMs: number, opType: string, payload: Record<string, unknown>) {
  logical += 1;
  return newEnvelope({
    workspaceId: WS,
    actorId: "0192f000-0000-7000-8000-0000000000ee",
    deviceId: "dev-verify",
    hlc: { physical: T0 + offsetMs, logical },
    opType,
    payload,
    timestamp: new Date(T0 + offsetMs).toISOString(),
  });
}

describe("validatePropertySetInput + readPropertySlotForVerification (pure write-verification seam)", () => {
  it("pure validation normalizes values without mutating tables and readback matches post-apply slot", () => {
    const store = new Store();
    const nodeId = "0192f000-0000-7000-8000-000000000001";
    const refNodeId = "0192f000-0000-7000-8000-000000000002";
    const schemaId = "0192f000-0000-7000-8000-0000000000aa";

    store.apply(stamp(1, "object.create", { objectId: nodeId, contentAst: [{ type: "text", text: "owner" }] }));
    store.apply(stamp(2, "object.create", { objectId: refNodeId, contentAst: [{ type: "text", text: "ref target" }] }));
    store.apply(
      stamp(3, "propertySchema.create", {
        propertySchemaId: schemaId,
        name: "textRefProp",
        type: "text",
        multi: true,
      }),
    );

    const countBefore = (store.database.prepare("SELECT COUNT(*) AS n FROM property_value").get() as { n: number }).n;
    const validated = validatePropertySetInput(store.database, {
      objectId: nodeId,
      propertySchemaId: schemaId,
      value: { nodeId: refNodeId },
      idx: 1,
    });
    const countAfter = (store.database.prepare("SELECT COUNT(*) AS n FROM property_value").get() as { n: number }).n;
    expect(countAfter).toBe(countBefore);
    expect(validated.value).toEqual({ nodeId: refNodeId });

    store.apply(
      stamp(4, "property.set", {
        objectId: nodeId,
        propertySchemaId: schemaId,
        value: validated.value,
        idx: 1,
      }),
    );
    const back = readPropertySlotForVerification(store.database, {
      objectId: nodeId,
      propertySchemaId: schemaId,
      idx: 1,
    });
    expect(back.present).toBe(true);
    expect(back.value).toEqual(validated.value);

    const elId = "0192f000-0000-7000-8000-0000000000e1";
    store.apply(
      stamp(5, "property.set", {
        objectId: nodeId,
        propertySchemaId: schemaId,
        value: "element-value",
        idx: 0,
        elementId: elId,
      }),
    );
    const elBack = readPropertySlotForVerification(store.database, {
      objectId: nodeId,
      propertySchemaId: schemaId,
      idx: 0,
      elementId: elId,
    });
    expect(elBack.present).toBe(true);
    expect(elBack.value).toBe("element-value");
    expect(elBack.elementId).toBe(elId);
    store.close();
  });

  it("rejects invalid idx, single-value idx > 0, and shape mismatch loudly while exposing tombstone HLC on blocked readback", () => {
    const store = new Store();
    const nodeId = "0192f000-0000-7000-8000-000000000010";
    const schemaId = "0192f000-0000-7000-8000-0000000000ab";
    store.apply(stamp(1, "object.create", { objectId: nodeId, contentAst: [{ type: "text", text: "n" }] }));
    store.apply(stamp(2, "propertySchema.create", { propertySchemaId: schemaId, name: "singleNum", type: "number", multi: false }));

    expect(() =>
      validatePropertySetInput(store.database, { objectId: nodeId, propertySchemaId: schemaId, value: 1, idx: -1 }),
    ).toThrow(PropertyValueShapeError);
    expect(() =>
      validatePropertySetInput(store.database, { objectId: nodeId, propertySchemaId: schemaId, value: 1, idx: 1 }),
    ).toThrow(/single-value/);
    expect(() =>
      validatePropertySetInput(store.database, { objectId: nodeId, propertySchemaId: schemaId, value: "not-a-number", idx: 0 }),
    ).toThrow(PropertyValueShapeError);

    store.apply(stamp(3, "property.set", { objectId: nodeId, propertySchemaId: schemaId, value: 7, idx: 0 }));
    expect(readPropertySlotForVerification(store.database, { objectId: nodeId, propertySchemaId: schemaId, idx: 0 }).present).toBe(true);
    store.apply(stamp(4, "property.unset", { objectId: nodeId, propertySchemaId: schemaId, idx: 0 }));
    const afterUnset = readPropertySlotForVerification(store.database, { objectId: nodeId, propertySchemaId: schemaId, idx: 0 });
    expect(afterUnset.present).toBe(false);
    expect(afterUnset.value).toBeNull();
    expect(afterUnset.hlc).not.toBeNull();
    store.close();
  });
});
