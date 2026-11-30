// node --test extension/   (from the repo root) - the copied personalisation still matches the server's.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import { it } from 'node:test';
import vm from 'node:vm';

import { personalize } from '../server/src/protocol.js';

const sandbox = { Math: Object.create(Math) }; // its own Math, so the test can fix random() on both sides
vm.runInNewContext(fs.readFileSync(new URL('./lib.js', import.meta.url), 'utf8'), sandbox);
const copy = sandbox.wuzie.personalize;

it('pace slows down as the list grows', () => {
    const gaps = [1, 25, 26, 100, 101, 300, 301, 5000].map((n) => sandbox.wuzie.pace(n));
    for (const { gapMin, gapMax } of gaps) assert.ok(gapMin >= 10 && gapMax > gapMin);
    for (let i = 1; i < gaps.length; i += 1) assert.ok(gaps[i].gapMin >= gaps[i - 1].gapMin);
    assert.deepEqual({ ...sandbox.wuzie.pace(5000) }, { gapMin: 45, gapMax: 90 }); // spread: the vm's Object differs
});

it('lib.js personalises exactly like the server', () => {
    const context = { name: 'Asha', phone: '919800000001', city: '', order_no: 'A-17' };
    const templates = [
        'Hi {name}', 'Hi {{name}}, order {order_no}', '{Hi|Hello|Hey} {name}!', 'From {city|your city}',
        '{Hi|{Hello|Greetings}} {unknown}', 'Price \\{fixed\\} \\| 10', '', '  spaced  ',
    ];
    for (const pick of [0, 0.5, 0.99]) {
        const realRandom = Math.random;
        Math.random = () => pick;
        sandbox.Math.random = () => pick;
        try {
            for (const t of templates) assert.equal(copy(t, context), personalize(t, context), `template ${JSON.stringify(t)}`);
        } finally {
            Math.random = realRandom;
        }
    }
});
