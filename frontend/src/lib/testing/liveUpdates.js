export function liveMessage(...events) {
  return { data: JSON.stringify({ version: 1, events }) };
}
