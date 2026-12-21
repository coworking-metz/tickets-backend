import test from 'ava'
import accepts from 'accepts'
import {DEFAULT_LOCALE, getLocale, translations} from '../i18n/index.js'
import {ErrorCode} from '../util/errors.js'

for (const [locale, messages] of Object.entries(translations)) {
  test(`every error code is translated in ${locale}`, t => {
    t.deepEqual(Object.keys(messages.errors).sort(), Object.values(ErrorCode).sort())
  })

  test(`${locale} has the same keys as ${DEFAULT_LOCALE}`, t => {
    t.deepEqual(Object.keys(messages.pages.oauthForward).sort(), Object.keys(translations[DEFAULT_LOCALE].pages.oauthForward).sort())
  })
}

const fakeRequest = acceptLanguage => ({
  get: () => acceptLanguage,
  acceptsLanguages: (...languages) => accepts({headers: {'accept-language': acceptLanguage}}).languages(...languages)
})

test('getLocale negotiates the request header on the language', t => {
  t.is(getLocale({req: fakeRequest('en-US,en;q=0.9')}), 'en-GB')
  t.is(getLocale({req: fakeRequest('fr-CA')}), 'fr-FR')
})

test('getLocale falls back to the user profile, then to the default locale', t => {
  const user = {profile: {locale: 'en-GB'}}
  t.is(getLocale({req: fakeRequest('fr'), user}), 'fr-FR')
  t.is(getLocale({req: fakeRequest('de'), user}), 'en-GB')
  t.is(getLocale({req: fakeRequest(undefined), user}), 'en-GB')
  t.is(getLocale({user}), 'en-GB')
  t.is(getLocale({user: {profile: {locale: 'de-DE'}}}), DEFAULT_LOCALE)
  t.is(getLocale({req: fakeRequest('de')}), DEFAULT_LOCALE)
  t.is(getLocale(), DEFAULT_LOCALE)
})
