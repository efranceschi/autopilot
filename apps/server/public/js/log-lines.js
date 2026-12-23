// ── A step's log in memory ──
/** The most lines a loaded step brings (EVENT_TAIL on the server). */
const LOG_TAIL = 300;

/**
 * What is missing from the lines in memory, or null. The server numbers them
 * from 0 without gaps, so a hole is a line lost on the way (it came while the
 * step was still loading), whatever the counts say. A long log starts late on
 * purpose, and an old one was compacted.
 */
function missingLines(s) {
  const list = s.events;
  if (!list.length) return (s.eventCount || 0) > 0 ? "all" : null;
  if (s.eventsDropped) return null;
  const first = list[0].seq, holes = list[list.length - 1].seq - first + 1 - list.length;
  return holes > 0 || (first > 0 && list.length < LOG_TAIL) ? `${first}:${holes}` : null;
}
if (typeof module !== "undefined") module.exports = { missingLines };
