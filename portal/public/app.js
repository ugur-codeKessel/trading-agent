const root = document.querySelector('#root');
const status = document.querySelector('#status');
const retry = document.querySelector('#retry');
retry.onclick = () => location.replace('/');
function message(text) {
  status.textContent = text;
  retry.hidden = false;
}
async function start() {
  const res = await fetch('/api/auth', {cache:'no-store'});
  if (!res.ok) throw new Error();
  const user = await res.json();
  if (user.authenticated) {
    const {showReport} = await import('./report.js');
    root.replaceChildren();
    await showReport(root, user.email);
    return;
  }
  if (!user.configured || !user.clientId) return message('Die Google-Anmeldung ist noch nicht eingerichtet. Der Zugang bleibt gesperrt.');
  status.textContent = new URLSearchParams(location.search).get('auth') === 'denied'
    ? 'Anmeldung abgelehnt. Bitte verwende ein freigegebenes Konto.' : '';
  const script = document.createElement('script');
  script.src='https://accounts.google.com/gsi/client';
  script.async=true;
  script.onerror=()=>message('Google konnte nicht geladen werden.');
  script.onload=()=>{
    try {
      google.accounts.id.initialize({client_id:user.clientId,ux_mode:'redirect',login_uri:location.origin+'/api/auth',auto_select:false});
      google.accounts.id.renderButton(document.querySelector('#google'),{type:'standard',size:'large',theme:'outline',text:'signin_with',locale:'de',shape:'pill'});
    } catch { message('Google konnte nicht gestartet werden.'); }
  };
  document.head.append(script);
}
window.addEventListener('pageshow', event=>{ if(event.persisted) location.reload(); });
start().catch(()=>{if(!status.isConnected) root.replaceChildren(status,retry);message('Verbindung fehlgeschlagen. Bitte versuche es erneut.');});
