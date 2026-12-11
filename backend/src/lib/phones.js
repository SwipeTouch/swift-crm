// Several numbers live in the existing text column, separated by commas.
function normalizeContactPhones(value) {
  if (value === null || value === undefined) return null;
  const parts = String(value)
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
  return parts.length ? parts.join(', ') : null;
}

module.exports = { normalizeContactPhones };
