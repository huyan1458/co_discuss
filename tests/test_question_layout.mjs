import test from "node:test";
import assert from "node:assert/strict";
import { questionLayout } from "../frontend/question-layout.js";

const notes = [4, 5].map(id => ({ id, question_explanation: { id, execution_id: 7 } }));
const running = { id: "work", execution_id: 7, slot_card: true, working: true };
const done = { id: 8, execution_id: 7, kind: "chat" };
for (const card of [running, done]) test("both explanations jump to " + card.id, () => {
  const layout = questionLayout([card, ...notes]);
  assert.deepEqual(layout.rows, [card]);
  assert.deepEqual(layout.groups.get(card.id), notes);
  assert.equal(layout.hidden.get(5), card.id);
});

test("standalone when missing, failed, withdrawn or manual", () => {
  const rows = [...notes, { ...running, failure: {} }, { ...done, withdrawn: "rewound" }, { id: 9 }];
  assert.deepEqual(questionLayout(rows).rows, rows);
  assert.deepEqual(questionLayout([done, { id: 9 }]).rows, [done, { id: 9 }]);
});
