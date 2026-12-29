import assert from 'node:assert/strict';
/** Exercise the installed product UI against the real paired app. These reserved fixture
 * endpoints are only saved. No default model, hidden credentials or actual proxy is contacted. */
export async function verifyPairedProxySettings({click,fill,see,evaluate,fetchJson,until}){
  const input='#settings-root details.model-panel input',save='#settings-root details.model-panel [data-network]';
  const original=(await fetchJson('/api/settings')).body;
  assert.equal(original.settings.network.proxyUrl,'','fresh temp settings expected');
  for(const value of ['socks5://127.0.0.1:18081','socks5h://127.0.0.1:18082','']){
    const summary='#settings-root details.model-panel summary';
    await see(summary);
    if(!await evaluate("document.querySelector('#settings-root details.model-panel').open"))await click(summary);
    await fill(input,value);await click(save);
    await until(async()=>(await fetchJson('/api/settings')).body.settings.network.proxyUrl===value,'paired proxy edit was not persisted');
    // Ask the settings UI to load fresh server state before editing the next revision.
    await click('#settings-root [data-sec=persona]');await see('#settings-root .settings-tab.active[data-sec=persona]');
    await click('#settings-root [data-sec=engines]');await see('#settings-root [data-tab=connections]');
    await click('#settings-root [data-tab=connections]');await see(summary);
    assert.equal(await evaluate("document.querySelector("+JSON.stringify(input)+").value"),value);
  }
}
