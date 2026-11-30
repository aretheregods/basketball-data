/** Normalize SQLite/ETL numeric representations while preserving meaningful nulls. */
export function normalizeComparableValue(value) {
	if (value === null || value === undefined || value === '') return null;
	if (typeof value === 'number') return Number.isFinite(value) ? value : String(value);
	if (typeof value === 'string' && value.trim() !== '') {
		const numeric = Number(value);
		if (Number.isFinite(numeric)) return numeric;
	}
	return String(value);
}

/** Compare database rows by stable identity and report additions, removals, and field changes. */
export function compareRows(currentRows, rebuiltRows, keyColumns, ignoredColumns = ['synced']) {
	const keyFor = (row) => keyColumns.map((column) => String(row[column])).join('|');
	const currentByKey = new Map(currentRows.map((row) => [keyFor(row), row]));
	const rebuiltByKey = new Map(rebuiltRows.map((row) => [keyFor(row), row]));
	const added = [];
	const removed = [];
	const changed = [];
	for (const [key, row] of rebuiltByKey) {
		const prior = currentByKey.get(key);
		if (!prior) { added.push(row); continue; }
		const fields = {};
		for (const column of Object.keys(row)) {
			if (keyColumns.includes(column) || ignoredColumns.includes(column)) continue;
			const currentValue = normalizeComparableValue(prior[column]);
			const rebuiltValue = normalizeComparableValue(row[column]);
			if (!Object.is(currentValue, rebuiltValue)) fields[column] = { current: prior[column], rebuilt: row[column] };
		}
		if (Object.keys(fields).length) changed.push({ key, fields });
	}
	for (const [key, row] of currentByKey) if (!rebuiltByKey.has(key)) removed.push(row);
	const fieldCounts = {};
	for (const difference of changed) for (const field of Object.keys(difference.fields)) fieldCounts[field] = (fieldCounts[field] || 0) + 1;
	return { added, removed, changed, fieldCounts, sample: changed.slice(0, 20) };
}
