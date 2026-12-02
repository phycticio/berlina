#!/bin/bash
# Prints the latest one-time code from the login service: who it is for, how old it is, and the
# code. Nothing else, and no links. (The raw notification also contains a link that CANCELS the code.)
# Admins who can log in see the same thing on Berlina's People page; this is for the first admin.
#   ssh home.local bash /Volumes/Extreme/berlina.mody.es/scripts/show-code.sh
set -euo pipefail
export PATH="/Applications/Docker.app/Contents/Resources/bin:/opt/homebrew/bin:$PATH"
cd "$(dirname "$0")/.."
docker compose exec -T app node --disable-warning=ExperimentalWarning -e "
import('/app/server/notifications.ts').then(({ latestMessage }) => {
  const m = latestMessage();
  if (!m) return console.log('No code has been issued yet.');
  const age = m.ageSeconds < 60 ? m.ageSeconds + ' s' : Math.round(m.ageSeconds / 60) + ' min';
  console.log('For:  ' + m.recipientName + ' <' + m.recipientEmail + '>');
  console.log('Sent: ' + age + ' ago' + (m.probablyExpired ? '  (probably EXPIRED: request a new code)' : ''));
  console.log('Code: ' + (m.code ?? '(this message has no code: ' + m.subject + ')'));
});" </dev/null
