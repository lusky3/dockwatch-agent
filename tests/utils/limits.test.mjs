import { describe, it, expect, vi } from 'vitest';
import { createRequire } from 'module';
import crypto from 'node:crypto';

const { sameName, fixRows } = createRequire(import.meta.url)('../../utils/limits.js');
const md5 = (value) => crypto.createHash('md5').update(value).digest('hex');

// As MariaDB 11.8 compares them with utf8mb4_unicode_ci
describe('names in a unique column', () => {
    it.each([
        ['Café', 'cafe'], ['cafe\u0301', 'CAFÉ'], ['straße', 'STRASSE'], ['a', 'a  '], ['a', 'a\u00a0'], ['a', 'a \u0301'], ['a\u0001', 'a'],
        ['alerts 😀', 'alerts 🚀'], ['𝒳', '😀'], ['ა', 'Ⴀ'], ['৴', '1'], ['ٵ', 'اء'], ['Øl', 'øL'], ['Łódź', 'łodz'], ['Đ', 'đ'],
    ])('%s and %s are the same', (a, b) => {
        expect(sameName(a, b)).toBe(true);
        expect(sameName(b, a)).toBe(true);
    });

    it.each([
        ['øl', 'ol'], ['łodz', 'lodz'], ['đ', 'd'], ['ð', 'd'], ['đ', 'ð'], ['ħ', 'h'], ['\u210f', 'h'], ['ї', 'і'], ['ў', 'у'], ['a 😀', 'a'], ['a 😀', 'a 😀😀'],
        ['a’', "a'"], ['‘a’', '“a”'], ['a', 'b'], ['a b', 'ab'],
    ])('%s and %s are not', (a, b) => {
        expect(sameName(a, b)).toBe(false);
    });
});

describe('rows upstream takes for the same', () => {
    const container = (id, hash) => ({ id, hash, updates: 1, frequency: '0 2 * * *' });
    const hashes = (...values) => {
        const warn = vi.fn();
        const rows = fixRows('container_settings', values.map((hash, i) => container(i + 1, hash)), warn);
        expect(rows.map((row) => row.id)).toEqual(values.map((_, i) => i + 1));
        return { hashes: rows.map((row) => row.hash), warn };
    };
    const names = (...values) => {
        const warn = vi.fn();
        const rows = fixRows('settings', values.map((name, i) => ({ id: i + 1, name, value: `v${i}` })), warn);
        expect(rows.map((row) => row.value)).toEqual(values.map((_, i) => `v${i}`));
        return { names: rows.map((row) => row.name), warn };
    };
    const a = 'a'.repeat(100);

    it('gives container hashes that are cut to the same one a hash of their own', () => {
        const { hashes: fixed, warn } = hashes(`${a}x`, `${a}y`, `${a}z`);
        expect(fixed).toEqual([a, md5(`${a}y`), md5(`${a}z`)]);
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('number 2'));
        expect(hashes(...fixed)).toMatchObject({ hashes: fixed, warn: expect.toSatisfy((again) => !again.mock.calls.length) });
    });

    it('keeps a hash that fits, whatever comes before it', () => {
        expect(hashes(`${a}x`, a).hashes).toEqual([md5(`${a}x`), a]);
    });

    it('keeps the hash of a real container, which is an md5 in lower case', () => {
        const real = md5('web');
        expect(hashes(real.toUpperCase(), real).hashes).toEqual([md5(real.toUpperCase()), real]);
        expect(hashes(md5('a'), md5('b')).warn).not.toHaveBeenCalled();
    });

    it('cuts and numbers the names of settings, and keeps their values', () => {
        const long = 'n'.repeat(150);
        const { names: fixed, warn } = names('Foo', 'foo', 'fóo', `${long}1`, `${long}2`);
        expect(fixed).toEqual(['Foo', 'foo (2)', 'fóo (3)', long, `${'n'.repeat(146)} (2)`]);
        expect(warn).toHaveBeenCalledWith(expect.stringContaining("'foo (2)'"));
        expect(names(...fixed).names).toEqual(fixed);
    });

    it('never takes the name of a setting in use for another one', () => {
        expect(names('UpdatesFrequency', 'updatesFrequency').names).toEqual(['UpdatesFrequency (2)', 'updatesFrequency']);
        // The primary could not save it otherwise
        expect(names('MIGRATION').names).toEqual(['MIGRATION (2)']);
    });

    it.each([['notification_link'], ['servers']])('keeps a name in %s that fits, over one that is cut', (table) => {
        const long = 'n'.repeat(150);
        expect(fixRows(table, [{ id: 1, name: `${long}x` }, { id: 2, name: long }]).map((row) => row.name)).toEqual([`${'n'.repeat(146)} (2)`, long]);
    });
});
