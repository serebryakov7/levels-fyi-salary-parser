import countries from 'i18n-iso-countries';

const enLocale = (await import('i18n-iso-countries/langs/en.json', { with: { type: 'json' } })).default;
const ruLocale = (await import('i18n-iso-countries/langs/ru.json', { with: { type: 'json' } })).default;
countries.registerLocale(enLocale);
countries.registerLocale(ruLocale);

export function normalizeCountryCode(countryInput) {
    if (!countryInput) return null;
    const s = String(countryInput).trim();
    if (s.length === 2) return s.toUpperCase();

    const codeEn = countries.getAlpha2Code(s, 'en');
    if (codeEn) return codeEn;
    const codeRu = countries.getAlpha2Code(s, 'ru');
    if (codeRu) return codeRu;

    return null;
}
