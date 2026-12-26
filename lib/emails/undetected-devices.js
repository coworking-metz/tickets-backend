import {greetings, helpAlert, paragraph, renderHtmlLayout, spacer} from './layout.js'

const SUBJECT = 'Vos appareils ne sont pas reconnus'

function render(user) {
  const body = `${greetings(user.firstName)},

Nous vous remercions de votre venue au Poulailler.
Cependant, <strong>aucun de vos appareils n'a été détecté sur place aujourd'hui</strong>.
Vous avez peut-être changé d'appareil ou son adresse MAC a changé&nbsp;: pensez à mettre à jour vos appareils depuis votre compte afin que votre présence soit bien prise en compte.

Merci et à très bientôt&nbsp;!

L'équipe du Poulailler`

  return {
    subject: SUBJECT,
    html: renderHtmlLayout(`${paragraph(body.replaceAll('\n', '<br />'))}${helpAlert(spacer(24), '')}`, SUBJECT)
  }
}

export default render
