/** Only join rows actually present in the same filtered, readable transcript. */
export function questionLayout(rows) {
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
  return { hidden, groups, rows: hidden.size ? rows.filter(row => !hidden.has(row.id)) : rows };
}
