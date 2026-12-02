/** @param {string} text @returns {string[]} */
export function parseReminderScheduleIds(text) {
  if (typeof text !== 'string' || text === '') return [];
  /** @type {string[]} */
  const ids = [];
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    const single = /^schedule_id_json:\s*(.+)$/u.exec(line);
    if (single !== null) {
      const id = parseJson(single[1]);
      if (typeof id === 'string' && id !== '') ids.push(id);
      continue;
    }
    const batch = /^reminders_json:\s*(.+)$/u.exec(line);
    if (batch === null) continue;
    const value = parseJson(batch[1]);
    if (!Array.isArray(value)) continue;
    for (const item of value) {
      const id = item?.schedule_id;
      if (typeof id === 'string' && id !== '') ids.push(id);
    }
  }
  return [...new Set(ids)];
}

/** @param {string} text @returns {unknown} */
function parseJson(text) {try{return JSON.parse(text);}catch{return undefined;}}
