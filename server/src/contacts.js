/**
 * Contact importers: CSV (hand-rolled, so quoted fields and BOMs behave) and
 * XLSX via SheetJS.  Both normalise, validate and de-duplicate by number.
 *
 * Expected header (case-insensitive, extra columns become personalisation
 * variables):  name,phone
 */

import { PhoneError, normalizePhone } from './protocol.js';

const NAME_KEYS = ['name', 'full_name', 'fullname', 'contact', 'first_name'];
const PHONE_KEYS = ['phone', 'number', 'phone_number', 'mobile', 'msisdn', 'whatsapp'];

export function normalizeHeader(key) {
    return String(key ?? '')
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '_')
        .replace(/^_+|_+$/g, '');
}

/** Split CSV text into rows, honouring quotes, escaped quotes and CRLF. */
export function parseCsv(text) {
    const rows = [];
    let row = [];
    let field = '';
    let inQuotes = false;
    const source = text.replace(/^﻿/, '');

    for (let i = 0; i < source.length; i += 1) {
        const char = source[i];
        if (inQuotes) {
            if (char === '"') {
                if (source[i + 1] === '"') {
                    field += '"';
                    i += 1;
                } else {
                    inQuotes = false;
                }
            } else {
                field += char;
            }
            continue;
        }
        if (char === '"') inQuotes = true;
        else if (char === ',') {
            row.push(field);
            field = '';
        } else if (char === '\n' || (char === '\r' && source[i + 1] !== '\n')) {
            // A lone CR (old Mac / some Excel exports) ends a row like LF; CRLF is ended by its LF.
            row.push(field);
            rows.push(row);
            row = [];
            field = '';
        } else if (char !== '\r') {
            field += char;
        }
    }
    if (field.length || row.length) {
        row.push(field);
        rows.push(row);
    }
    return rows;
}

function pick(row, keys) {
    for (const key of keys) {
        const value = row[key];
        if (value) return String(value).trim();
    }
    return '';
}

/**
 * Shared by both importers: normalise, validate, de-duplicate.
 * @returns {{contacts: Array, errors: string[], duplicates: number}}
 */
/**
 * The most rows one contact file brings in, as the campaign importer (campaign/importer.js MAX_ROWS): a 200,000-row
 * sheet was parsed and saved row by row in one request, freezing the server for every business (FEAT13).
 */
export const MAX_IMPORT_ROWS = 50_000;
const capRows = (rows) => {
    if (rows.length > MAX_IMPORT_ROWS) {
        throw new Error(`A file can bring in at most ${MAX_IMPORT_ROWS.toLocaleString('en-IN')} contacts; this one has ${rows.length.toLocaleString('en-IN')} rows. Split it into smaller files.`);
    }
    return rows;
};

export function rowsToContacts(rows, defaultCountryCode = '') {
    capRows(rows);
    const result = { contacts: [], errors: [], duplicates: 0, detectedVariables: [] };
    const seen = new Set();
    const variables = new Set();

    rows.forEach((rawRow, index) => {
        const lineNumber = index + 2; // row 1 is the header
        const row = {};
        for (const [key, value] of Object.entries(rawRow)) {
            if (key === null || key === undefined) continue;
            // "Full Name" and "Phone Number" are what spreadsheets actually
            // contain, so headers are matched in their snake_case form.
            const normalizedKey = normalizeHeader(key);
            if (!normalizedKey) continue;
            variables.add(normalizedKey);
            row[normalizedKey] = value === null || value === undefined
                ? '' : String(value).trim();
        }
        if (!Object.values(row).some((value) => value !== '')) return;

        const phoneRaw = pick(row, PHONE_KEYS);
        if (!phoneRaw) {
            result.errors.push(`Row ${lineNumber}: missing phone number`);
            return;
        }
        let phone;
        try {
            phone = normalizePhone(phoneRaw, defaultCountryCode);
        } catch (err) {
            if (!(err instanceof PhoneError)) throw err;
            result.errors.push(`Row ${lineNumber}: ${err.message}`);
            return;
        }
        if (seen.has(phone)) {
            result.duplicates += 1;
            return;
        }
        seen.add(phone);

        const extra = {};
        for (const [key, value] of Object.entries(row)) {
            if (!NAME_KEYS.includes(key) && !PHONE_KEYS.includes(key)) extra[key] = value;
        }
        result.contacts.push({ name: pick(row, NAME_KEYS), phone, extra });
    });

    result.detectedVariables = ['name', 'phone',
        ...[...variables].filter((key) => !NAME_KEYS.includes(key) && !PHONE_KEYS.includes(key))];
    return result;
}

export function importCsv(text, defaultCountryCode = '') {
    const rows = parseCsv(text);
    if (!rows.length) return { contacts: [], errors: ['file is empty'], duplicates: 0, detectedVariables: [] };
    const header = rows[0].map((h) => h.trim());
    const records = rows.slice(1).map((cells) =>
        Object.fromEntries(header.map((key, i) => [key, cells[i] ?? ''])));
    return rowsToContacts(records, defaultCountryCode);
}

/**
 * Excel shows a long whole number (a phone with its country code, 919876543210) as 9.19877E+11, and that text is what
 * `raw: false` hands back: the digits are gone. The cell still holds the exact value, so its text is spelled out.
 */
function spellOutIntegers(sheet) {
    for (const [address, cell] of Object.entries(sheet)) {
        if (address[0] !== '!' && cell?.t === 'n' && Number.isInteger(cell.v) && /E\+/i.test(cell.w ?? '')) cell.w = String(cell.v);
    }
}

/**
 * Date cells as ISO (YYYY-MM-DD), from the serial number: Excel's own "m/d/yy" text read 5 March as 3 May on an Indian
 * sheet, and any day past the 12th as nothing, so birthdays went out on the wrong day or never (MOD3). As
 * paymentReminders.js does for due dates. The workbook must be read with `cellNF: true` (the cell's format).
 */
function isoDateCells(XLSX, sheet) {
    const { SSF } = XLSX.default ?? XLSX;
    for (const [ref, cell] of Object.entries(sheet)) {
        if (ref.startsWith('!') || cell?.t !== 'n' || !cell.z || !SSF.is_date(cell.z)) continue;
        const d = SSF.parse_date_code(cell.v);
        if (d) cell.w = `${d.y}-${String(d.m).padStart(2, '0')}-${String(d.d).padStart(2, '0')}`;
    }
}

export async function importXlsx(buffer, defaultCountryCode = '') {
    const XLSX = await import('xlsx');
    const book = XLSX.read(buffer, { type: 'buffer', cellNF: true });
    const sheetName = book.SheetNames[0];
    if (sheetName) {
        spellOutIntegers(book.Sheets[sheetName]);
        isoDateCells(XLSX, book.Sheets[sheetName]);
    }
    if (!sheetName) return { contacts: [], errors: ['workbook has no sheets'], duplicates: 0, detectedVariables: [] };
    const records = XLSX.utils.sheet_to_json(book.Sheets[sheetName], { defval: '', raw: false });
    return rowsToContacts(records, defaultCountryCode);
}

/** Dispatch on the file name. */
export async function importContacts(filename, buffer, defaultCountryCode = '') {
    if (/\.xlsx?$|\.xlsm$/i.test(filename)) {
        return importXlsx(buffer, defaultCountryCode);
    }
    return importCsv(buffer.toString('utf8'), defaultCountryCode);
}

// ------------------------------------------------- mapped import wizard --
// The plain importer above guesses columns by header name; the contacts page
// lets the operator say which column is which. These helpers back that flow
// and never change what `importContacts` returns.

export const PREVIEW_ROWS = 10;
const EMAIL_KEYS = ['email', 'e_mail', 'email_address', 'mail'];
const TAG_KEYS = ['tags', 'tag', 'labels', 'label', 'groups', 'group'];
const CONSENT_KEYS = ['consent', 'opt_in', 'optin', 'opted_in', 'whatsapp_consent'];
// A consent cell is its own proof ("yes", "signed form 3 Mar", "website checkbox"): any answer but a no counts.
const NO_CONSENT = /^(no|n|false|0|none|unknown|-|opt(ed)?[ _-]?out)$/i;

/** Rows looked at for the header: a sheet's title and notes sit above it, never this far down. */
const HEADER_SCAN = 10;

/**
 * Where the header row is: the first of the top rows with the most filled cells. A report-style sheet opens with
 * a merged title ("PURPLE TEAM · 4 passes", one filled cell) above the real headers; taking row 1 then gave a
 * single column.
 */
export function headerRow(table) {
    const filled = table.slice(0, HEADER_SCAN).map((row) => row.filter(Boolean).length);
    return Math.max(0, filled.indexOf(Math.max(0, ...filled)));
}

/** Raw header row + body rows (strings), from CSV or the first XLSX sheet. */
export async function parseTable(filename, buffer) {
    let table;
    if (/\.xlsx?$|\.xlsm$/i.test(filename)) {
        const XLSX = await import('xlsx');
        const book = XLSX.read(buffer, { type: 'buffer', cellNF: true });
        const sheet = book.Sheets[book.SheetNames[0]];
        if (sheet) {
            spellOutIntegers(sheet);
            isoDateCells(XLSX, sheet);
        }
        table = sheet ? XLSX.utils.sheet_to_json(sheet, { header: 1, defval: '', raw: false }) : [];
    } else {
        table = parseCsv(buffer.toString('utf8'));
    }
    table = table.map((row) => (Array.isArray(row) ? row : []).map((cell) => String(cell ?? '').trim()));
    const at = headerRow(table);
    const headers = [...(table[at] ?? [])];
    while (headers.length && !headers.at(-1)) headers.pop();
    const rows = table.slice(at + 1)
        .map((row) => headers.map((_, i) => row[i] ?? ''))
        .filter((row) => row.some(Boolean));
    return { headers, rows };
}

/** One target per column: phone | name | email | tags | consent | custom:<key> | ignore. */
/**
 * What is wrong with a phone column before it is imported: numbers that are not valid, repeats, Indian
 * numbers that are not Indian-mobile-shaped (+91 then 10 digits from 6-9: landlines and typos; WhatsApp is on mobiles)
 * and numbers outside the default country. Up to 3 examples each.
 * No WhatsApp lookup: checking a whole list against WhatsApp is a spam signal of its own.
 * shortcut: the landline check knows India (+91) only, the main market; add a rule per country when needed.
 */
export function phoneQuality(values, defaultCountryCode = '') {
    const cc = String(defaultCountryCode ?? '').replace(/\D/g, '');
    const out = { checked: 0, invalid: 0, duplicates: 0, landline: 0, foreign: 0, examples: { invalid: [], duplicates: [], landline: [], foreign: [] } };
    const note = (kind, raw) => {
        out[kind] += 1;
        if (out.examples[kind].length < 3) out.examples[kind].push(String(raw).trim());
    };
    const seen = new Set();
    for (const raw of values) {
        if (raw == null || String(raw).trim() === '') continue;
        out.checked += 1;
        let phone;
        try {
            phone = normalizePhone(raw, cc);
        } catch {
            note('invalid', raw);
            continue;
        }
        if (seen.has(phone)) note('duplicates', raw);
        seen.add(phone);
        if (cc && !phone.startsWith(cc)) note('foreign', raw);
        else if (phone.startsWith('91') && !/^91[6-9]\d{9}$/.test(phone)) note('landline', raw);
    }
    return out;
}

/** A phone check per column, for the columns that look like phones (half their sample is valid), else null. */
export function columnQuality(headers, rows, defaultCountryCode = '') {
    return headers.map((_, i) => {
        const sample = rows.slice(0, 20).map((r) => r[i]).filter((v) => String(v ?? '').trim());
        const valid = sample.filter((v) => { try { normalizePhone(v, defaultCountryCode); return true; } catch { return false; } });
        return sample.length && valid.length * 2 >= sample.length ? phoneQuality(rows.map((r) => r[i]), defaultCountryCode) : null;
    });
}

export function suggestMapping(headers) {
    const used = new Set();
    return headers.map((header) => {
        const key = normalizeHeader(header);
        if (!key) return 'ignore';
        const claim = (target, keys) => {
            if (used.has(target) || !keys.includes(key)) return null;
            used.add(target);
            return target;
        };
        return claim('phone', PHONE_KEYS) ?? claim('name', NAME_KEYS) ?? claim('email', EMAIL_KEYS)
            ?? claim('tags', TAG_KEYS) ?? claim('consent', CONSENT_KEYS) ?? `custom:${key}`;
    });
}

/**
 * Accept the mapping as an array aligned with the headers, or an object keyed
 * by header text. Returns the aligned array, or throws a message to show.
 */
export function resolveMapping(headers, mapping) {
    let list = mapping;
    if (typeof list === 'string') {
        try {
            list = JSON.parse(list);
        } catch {
            throw new Error('mapping is not valid JSON');
        }
    }
    if (list && !Array.isArray(list) && typeof list === 'object') {
        list = headers.map((header) => list[header] ?? 'ignore');
    }
    if (!Array.isArray(list)) throw new Error('mapping must be a list of column targets');
    const out = headers.map((_, i) => {
        const target = String(list[i] ?? 'ignore').trim();
        if (['phone', 'name', 'email', 'tags', 'consent', 'ignore'].includes(target)) return target;
        if (target.startsWith('custom:') && target.slice(7).trim()) return `custom:${target.slice(7).trim()}`;
        throw new Error(`unknown target "${target}" for column ${i + 1}`);
    });
    for (const single of ['phone', 'name', 'email', 'consent']) {
        if (out.filter((t) => t === single).length > 1) throw new Error(`only one column can be ${single}`);
    }
    if (!out.includes('phone')) throw new Error('map one column to phone');
    return out;
}

/** Rows to contacts under an explicit mapping: same validation as the importer. */
export function mappedRowsToContacts(rows, mapping, defaultCountryCode = '') {
    capRows(rows);
    const result = { contacts: [], errors: [], duplicates: 0, detectedVariables: [] };
    const seen = new Set();
    rows.forEach((cells, index) => {
        const lineNumber = index + 2;
        const contact = { name: '', email: '', phone: '', tags: [], customFields: {} };
        let phoneRaw = '';
        mapping.forEach((target, i) => {
            const value = String(cells[i] ?? '').trim();
            if (target === 'phone') phoneRaw = value;
            else if (target === 'name') contact.name = value;
            else if (target === 'email') contact.email = value;
            else if (target === 'tags') contact.tags.push(...value.split(/[,;|]/).map((t) => t.trim()).filter(Boolean));
            else if (target === 'consent' && value && !NO_CONSENT.test(value)) {
                // A no or a blank leaves the contact's consent as it was: an import never withdraws it.
                contact.optInStatus = 'opted_in';
                contact.consentText = value;
            } else if (target.startsWith('custom:') && value) contact.customFields[target.slice(7)] = value;
        });
        if (!phoneRaw) {
            result.errors.push(`Row ${lineNumber}: missing phone number`);
            return;
        }
        try {
            contact.phone = normalizePhone(phoneRaw, defaultCountryCode);
        } catch (err) {
            if (!(err instanceof PhoneError)) throw err;
            result.errors.push(`Row ${lineNumber}: ${err.message}`);
            return;
        }
        if (seen.has(contact.phone)) {
            result.duplicates += 1;
            return;
        }
        seen.add(contact.phone);
        result.contacts.push(contact);
    });
    result.detectedVariables = ['name', 'phone',
        ...mapping.filter((t) => t.startsWith('custom:')).map((t) => t.slice(7))];
    return result;
}

// ------------------------------------------------------------- export --
/**
 * One CSV cell: quoted when it holds a quote, comma or newline, and defused
 * when a spreadsheet would read it as a formula (= + - @, tab, CR).
 */
export function csvCell(value) {
    let text = value === null || value === undefined ? '' : String(value);
    if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
    return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export function contactsToCsv(contacts) {
    const keys = [...new Set(contacts.flatMap((c) => Object.keys(c.customFields ?? {})))].sort();
    // opted_in_at / opt_in_source: the latest opt-in proof (opt_ins), so the sheet carries its own evidence.
    const header = ['name', 'phone', 'email', 'tags', 'opt_in_status', 'opted_in_at', 'opt_in_source', 'opted_out',
        'status', 'source', 'created_at', ...keys];
    const lines = [header.map(csvCell).join(',')];
    for (const c of contacts) {
        lines.push([
            c.name, c.phone, c.email, (c.tags ?? []).join(', '), c.optInStatus,
            c.optIn?.at ?? '', c.optIn?.source ?? '', c.optedOut ? 'yes' : 'no',
            c.status, c.source, c.createdAt, ...keys.map((k) => c.customFields?.[k] ?? ''),
        ].map(csvCell).join(','));
    }
    // BOM so Excel opens UTF-8 names correctly.
    return `\uFEFF${lines.join('\r\n')}\r\n`;
}

// -------------------------------------------------------------- paste --
const NUMBER_RUN = /\+?\d[\d ()\-.]{5,}\d/g;

/**
 * Phone numbers in pasted text: one per line, comma-separated or mixed into sentences ("call 98765 43210").
 * Returns { valid: [stored form, first time seen], invalid: [as typed], duplicates: repeats within the paste }.
 */
export function pastedNumbers(text, defaultCountryCode = '') {
    const runs = [];
    for (const piece of String(text ?? '').split(/[\r\n,;\t|/]+/)) {
        for (const run of piece.match(NUMBER_RUN) ?? []) {
            // Spaced numbers in a row read as one long run: split it back into its words.
            if (run.replace(/\D/g, '').length > 15) runs.push(...run.split(/\s+/).filter((w) => /\d{7,}/.test(w.replace(/\D/g, ''))));
            else runs.push(run.trim());
        }
    }
    const seen = new Set();
    const result = { valid: [], invalid: [], duplicates: 0 };
    for (const raw of runs) {
        let phone;
        try {
            phone = normalizePhone(raw, defaultCountryCode);
        } catch (err) {
            if (!(err instanceof PhoneError)) throw err;
            result.invalid.push(raw);
            continue;
        }
        if (seen.has(phone)) result.duplicates += 1;
        else { seen.add(phone); result.valid.push(phone); }
    }
    return result;
}
