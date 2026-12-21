import {readFileSync} from 'node:fs'
import {get} from 'lodash-es'

export const LOCALES = ['fr-FR', 'en-GB']
export const DEFAULT_LOCALE = 'fr-FR'

export const translations = Object.fromEntries(LOCALES.map(locale => [
  locale,
  JSON.parse(readFileSync(new URL(`locales/${locale}.json`, import.meta.url), 'utf8'))
]))

/**
 * Supported locale matching the request's Accept-Language header, if any.
 * Negotiation is made on the language only, so that `en-US` gets `en-GB`.
 */
function getRequestLocale(req) {
  if (!req?.get('Accept-Language')) {
    return
  }

  const language = req.acceptsLanguages(...LOCALES.map(locale => locale.split('-')[0]))
  return LOCALES.find(locale => locale.startsWith(`${language}-`))
}

/**
 * Locale to use, by order of preference:
 * the request's Accept-Language header, the user's profile, then the default locale
 */
export function getLocale({req, user} = {}) {
  const profileLocale = LOCALES.includes(user?.profile?.locale) ? user.profile.locale : undefined
  return getRequestLocale(req) ?? profileLocale ?? DEFAULT_LOCALE
}

/**
 * Translate a key such as `errors.INVALID_API_KEY`, replacing `{param}` placeholders.
 * Falls back to the default locale, then returns undefined if the key is unknown.
 */
export function t(locale, key, params = {}) {
  const message = get(translations[locale], key) ?? get(translations[DEFAULT_LOCALE], key)
  return message?.replaceAll(/{(\w+)}/g, (placeholder, name) => params[name] ?? placeholder)
}
