/**
 * Message personalisation, copied from the server so the extension writes each message exactly as a campaign
 * would: server/src/protocol.js `personalize` and server/src/campaign/spintax.js `parseSpintax`.
 * shortcut: copied (content scripts cannot import the server's modules); a change there must be repeated here.
 * lib.test.mjs checks the two still agree.
 */

(() => {
    const ESCAPED_OPEN = '\u0000OPEN\u0000';
    const ESCAPED_CLOSE = '\u0000CLOSE\u0000';
    const ESCAPED_PIPE = '\u0000PIPE\u0000';

    function parseSpintax(text, rng = Math.random) {
        if (!text || typeof text !== 'string') return '';
        let source = text.replace(/\\\{/g, ESCAPED_OPEN).replace(/\\\}/g, ESCAPED_CLOSE).replace(/\\\|/g, ESCAPED_PIPE);
        for (;;) {
            const group = findInnermostGroup(source);
            if (!group) break;
            const choices = source.slice(group.start + 1, group.end).split('|');
            const index = Math.min(choices.length - 1, Math.floor(Math.max(0, rng()) * choices.length));
            source = source.slice(0, group.start) + (choices[index] ?? '').trim() + source.slice(group.end + 1);
        }
        return source.replaceAll(ESCAPED_OPEN, '{').replaceAll(ESCAPED_CLOSE, '}').replaceAll(ESCAPED_PIPE, '|').trim();
    }

    function findInnermostGroup(text) {
        let start = -1;
        for (let i = 0; i < text.length; i += 1) {
            if (text[i] === '{') start = i;
            else if (text[i] === '}' && start !== -1) {
                if (text.slice(start + 1, i).includes('|')) return { start, end: i };
                start = -1;
            }
        }
        return null;
    }

    function personalize(template, context = {}) {
        if (!template) return '';
        const single = String(template).replace(/\{\{\s*(\w+)\s*\}\}/g, '{$1}');
        const fallbackResolved = single.replace(/\{(\w+)\|([^{}]*)\}/g, (match, key, fallback) => {
            if (!Object.prototype.hasOwnProperty.call(context, key)) return match;
            const value = context[key];
            if (value === undefined || value === null || String(value) === '') return fallback;
            return String(value);
        });
        return parseSpintax(fallbackResolved).replace(/\{(\w+)\}/g, (match, key) => {
            const value = context[key];
            if (value === undefined || value === null) return match;
            return String(value);
        }).trim();
    }

    /**
     * The random gap between messages (seconds), set by the list size: a big list goes slower, so a day's bulk
     * sending looks less like a bot to WhatsApp. content.js adds a few minutes' break every 15-25 sends on top.
     * shortcut: fixed tiers; tune them if numbers still get flagged.
     */
    function pace(count) {
        const [gapMin, gapMax] = count <= 25 ? [3, 6] : count <= 100 ? [4, 8] : count <= 300 ? [5, 10] : [6, 12];
        return { gapMin, gapMax };
    }

    globalThis.wuzie = { personalize, parseSpintax, pace };
})();
