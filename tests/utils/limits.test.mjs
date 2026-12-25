import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';

const { sameName } = createRequire(import.meta.url)('../../utils/limits.js');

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
