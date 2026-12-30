const root = document.querySelector('#root');
const status = document.querySelector('#status');
const retry = document.querySelector('#retry');
const button = document.querySelector('#google');
const feedback = new Map([
  ['account','Dieses Google-Konto ist nicht freigegeben. Wähle im Google-Fenster „Anderes Konto verwenden“ und melde dich mit deinem freigegebenen Google-Konto an.'],
  ['challenge','Die Anmeldebestätigung ist abgelaufen oder das Browser-Cookie fehlt. Bitte lade die Seite neu und erlaube Cookies für diese Seite.'],
  ['verification','Der Google-Nachweis konnte nicht bestätigt werden. Bitte melde dich erneut an.'],
  ['configuration','Die Google-Anmeldung ist noch nicht eingerichtet. Der Zugang bleibt gesperrt.'],
  ['origin','Die Anmeldeadresse stimmt nicht mit der Webseite überein. Öffne das Portal in einem eigenen Tab.'],
  ['format','Die Google-Antwort war unvollständig. Bitte starte die Anmeldung erneut.'],
  ['session','Die Sitzung konnte nicht angelegt werden. Bitte versuche es erneut.'],
  ['cookies','Der Browser konnte die Sitzung nicht speichern. Erlaube Cookies für diese Seite und versuche es erneut.'],
  ['denied','Der vorherige Anmeldeversuch ist fehlgeschlagen. Bitte wähle dein Google-Konto erneut aus.'],
  ['network','Die Verbindung zum Portal ist fehlgeschlagen. Bitte versuche es erneut.'],
  ['script','Google konnte nicht geladen werden. Bitte prüfe deine Verbindung und lade die Seite neu.']
]);

retry.onclick = () => location.replace('/');
function message(code, selectedEmail) {
  status.textContent = feedback.get(code) || feedback.get('network');
  if (code === 'account' && selectedEmail) {
    const id = document.createElement('bdi');
    id.textContent = selectedEmail;
    status.replaceChildren('Google hat ', id, ' bestätigt. Dieses Google-Konto ist nicht freigegeben. Bitte wähle „Anderes Konto verwenden“ und anschließend dein freigegebenes Google-Konto.');
  }
  retry.hidden = code === 'account' || code === 'denied';
}
async function authInfo(begin = false) {
  const res = await fetch(begin ? '/api/auth?start=1' : '/api/auth', {cache:'no-store', credentials:'same-origin'});
  if (!res.ok) throw new Error();
  return res.json();
}
async function dashboard(user) {
  const {showReport} = await import('./report.js');
  history.replaceState(null, '', '/');
  root.replaceChildren();
  await showReport(root, user.email);
}

let pending = false;
async function finish(response, nonce) {
  if (pending) return;
  if (!response?.credential) return message('format');
  pending = true;
  status.textContent = 'Google-Konto wird geprüft …';
  retry.hidden = true;
  try {
    const res = await fetch('/api/auth?popup=1', {
      method:'POST', cache:'no-store', credentials:'same-origin', redirect:'error',
      headers:{'Content-Type':'application/json','X-Login-Nonce':nonce},
      body:JSON.stringify({credential:response.credential})
    });
    const data = await res.json();
    if (!res.ok || !data.authenticated) return message(data.error, data.selectedEmail);
    const user = await authInfo();
    if (!user.authenticated) return message('cookies');
    await dashboard(user);
  } catch {
    message('network');
  } finally { pending = false; }
}

async function start() {
  const user = await authInfo(true);
  if (user.authenticated) return dashboard(user);
  if (!user.configured || !user.clientId) return message('configuration');
  if (!user.nonce) return message('challenge');
  const prompt = new URLSearchParams(location.search).get('auth');
  if (feedback.has(prompt)) message(prompt);
  else status.textContent = '';
  const script = document.createElement('script');
  script.src='https://accounts.google.com/gsi/client';
  script.async=true;
  script.onerror=()=>message('script');
  script.onload=()=>{
    try {
      google.accounts.id.initialize({
        client_id:user.clientId, ux_mode:'popup', auto_select:false, button_auto_select:false,
        nonce:user.nonce, callback:response=>finish(response, user.nonce)
      });
      google.accounts.id.renderButton(button, {
        type:'standard', size:'medium', theme:'outline', text:'signin_with', locale:'de', shape:'rectangular'
      });
    } catch { message('script'); }
  };
  document.head.append(script);
}
window.addEventListener('pageshow', event=>{ if(event.persisted) location.reload(); });
start().catch(()=>{if(!status.isConnected) root.replaceChildren(status,retry);message('network');});
