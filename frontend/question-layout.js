/** Only join rows actually present in the same filtered, readable transcript. */
export function questionLayout(rows, previous = null) {
  const hidden = new Map(), groups = new Map(), hosts = new Map();
  for (const row of rows) {
    if (!row.execution_id || row.withdrawn || row.question_explanation) continue;
    if (row.slot_card ? row.working && !row.failure && !row.retry : row.kind === "chat") {
      if (!row.slot_card || !hosts.has(row.execution_id)) hosts.set(row.execution_id, row.id);
    }
  }
  for (const row of rows) {
    if (!row.question_explanation || row.withdrawn) continue;
    const host = hosts.get(row.question_explanation.execution_id);
    if (host == null) continue;
    hidden.set(row.id, host);
    if (!groups.has(host)) groups.set(host, []);
    groups.get(host).push(row);
  }
  // The transcript memo depends on the map, individual cards on their own group.
  // Keep both identities when unrelated rows change, never reuse a replaced explanation.
  let unchanged = previous?.groups.size === groups.size;
  for (const [host, notes] of groups) {
    const prior = previous?.groups.get(host);
    if (prior?.length === notes.length && notes.every((note, index) => note === prior[index])) groups.set(host, prior);
    else unchanged = false;
  }
  return { hidden, groups: unchanged ? previous.groups : groups, rows: hidden.size ? rows.filter(row => !hidden.has(row.id)) : rows };
}
