// Static HTML is visible before module dependencies arrive. Do not expose live
// controls until the actual application's event handlers have all been installed.
// Backend refresh is independent and can report its own errors after readiness.
const shell=document.querySelector('.app-shell');
const startup=document.getElementById('goal-ui-startup');
import('./goal-app.js').then(()=>{
  shell.removeAttribute('inert');
  shell.setAttribute('aria-busy','false');
  startup.hidden=true;
}).catch(error=>{
  // Stay non-interactive rather than suggesting that an unbound control works.
  startup.setAttribute('role','alert');
  document.getElementById('goal-ui-startup-text').textContent='界面初始化失败，请重新加载。';
  document.getElementById('goal-ui-reload').hidden=false;
  console.error('Goal UI initialization failed',error);
});
