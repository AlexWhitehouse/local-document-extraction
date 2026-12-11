// Undo for expected-answer edits on one document's working copy.
// Identities are "<field name>:<data type>", so every type of one field shares a name. A field is undone as a
// unit: a type replacement deletes one identity and adds another, and undoing only half of it would leave both
// versions, or neither.
const fieldName = (identity) => identity.slice(0, identity.lastIndexOf(":"));

// What a set holds for one identity. A missing key records explicit absence.
const slotOf = (set, identity) => ({
  ...(Object.hasOwn(set.references, identity) && { reference: structuredClone(set.references[identity]) }),
  ...(Object.hasOwn(set.definitions, identity) && { definition: structuredClone(set.definitions[identity]) }),
});

const sameSlot = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const writeSlot = (references, definitions, identity, slot) => {
  if (Object.hasOwn(slot, "reference")) references[identity] = structuredClone(slot.reference);
  else delete references[identity];

  if (Object.hasOwn(slot, "definition")) definitions[identity] = structuredClone(slot.definition);
  else delete definitions[identity];
};

// Records how to turn `after` back into `before`, across every identity either set holds, grouped by field.
// Returns null when the sets hold the same answers.
export function referenceInverse(before, after) {
  const identities = new Set([
    ...Object.keys(before.references),
    ...Object.keys(before.definitions),
    ...Object.keys(after.references),
    ...Object.keys(after.definitions),
  ]);

  const fields = new Map();

  for (const identity of identities) {
    const change = { identity, before: slotOf(before, identity), after: slotOf(after, identity) };

    if (sameSlot(change.before, change.after)) continue;

    const name = fieldName(identity),
      field = fields.get(name);

    if (field) field.push(change);
    else fields.set(name, [change]);
  }

  return fields.size ? [...fields.values()] : null;
}

// Puts back each field whose identities all still hold what the edit left. A field edited since keeps the newer
// work in full; fields the edit didn't touch are never visited.
export function applyReferenceInverse(set, inverse) {
  const references = { ...set.references },
    definitions = { ...set.definitions };

  for (const field of inverse) {
    if (!field.every(({ identity, after }) => sameSlot(slotOf(set, identity), after))) continue;

    for (const { identity, before } of field) writeSlot(references, definitions, identity, before);
  }

  return { references, definitions };
}
