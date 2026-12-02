import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

import { DEFAULT_PACE, readExtensionPace, saveExtensionPace } from '../src/campaign/extensionPace.js';

const fresh = () => {
    const db = new DatabaseSync(':memory:');
    db.exec('CREATE TABLE platform_policy (scope TEXT, key TEXT, value TEXT, updated_at TEXT, PRIMARY KEY (scope, key))');
    return db;
};

test('WhatsApp Web speed: defaults, a partial save, and refusals', () => {
    const db = fresh();
    assert.deepEqual(readExtensionPace(db), DEFAULT_PACE);
    assert.deepEqual(saveExtensionPace(db, { gapMin: 2, gapMax: 5 }), { ...DEFAULT_PACE, gapMin: 2, gapMax: 5 });
    assert.equal(readExtensionPace(db).gapMax, 5, 'kept across reads');
    assert.throws(() => saveExtensionPace(db, { gapMin: 9 }), /longest gap/, 'min above the saved max');
    assert.throws(() => saveExtensionPace(db, { breakEvery: 1 }), /breakEvery/);
    assert.throws(() => saveExtensionPace(db, { gapMin: 2.5 }), /gapMin/);
    assert.throws(() => saveExtensionPace(db, { breakMinutes: '3' }), /breakMinutes/);
    assert.equal(readExtensionPace(db).gapMin, 2, 'a refused save changes nothing');
});
