/**
 * A date cell in an imported sheet reads as YYYY-MM-DD, whatever Excel's own display format: "3/5/90" (its US m/d/yy)
 * was 3 May on an Indian sheet, and 15 Jan 1990 ("1/15/90") was no date at all, so birthday greetings went out on the
 * wrong day or never (MOD3).
 */

import assert from 'node:assert/strict';
import { it } from 'node:test';

import { importXlsx, parseTable } from '../src/contacts.js';
import { parseDayMonth } from '../src/contactGreetings.js';

async function sheetWith(rows) {
    const XLSX = await import('xlsx');
    const book = XLSX.utils.book_new();
    // cellDates: real date cells, as Excel writes a typed-in date.
    XLSX.utils.book_append_sheet(book, XLSX.utils.json_to_sheet(rows, { cellDates: true }), 'Contacts');
    return XLSX.write(book, { type: 'buffer', bookType: 'xlsx' });
}

it('reads birthdays from Excel date cells day-true (MOD3)', async () => {
    const buffer = await sheetWith([
        { Name: 'Asha', Phone: '919800000001', DOB: new Date(Date.UTC(1990, 2, 5)) },
        { Name: 'Ravi', Phone: '919800000002', DOB: new Date(Date.UTC(1990, 0, 15)) },
    ]);
    const { contacts } = await importXlsx(buffer, '91');
    const dob = (name) => contacts.find((c) => c.name === name)?.extra?.DOB ?? contacts.find((c) => c.name === name)?.extra?.dob;
    assert.equal(dob('Asha'), '1990-03-05');
    assert.deepEqual(parseDayMonth(dob('Asha')), { day: 5, month: 3 });
    assert.deepEqual(parseDayMonth(dob('Ravi')), { day: 15, month: 1 });
    const table = await parseTable('people.xlsx', buffer);
    assert.ok(JSON.stringify(table).includes('1990-01-15'), 'the import wizard reads the same');
});
