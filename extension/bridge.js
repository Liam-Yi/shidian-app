const REQUEST = 'shidian-web';
const RESPONSE = 'shidian-extension';
function reply(id, result) {
  window.postMessage({ from:RESPONSE, id, ...result }, location.origin);
}
window.addEventListener('message', async event => {
  const value = event.data;
  if (event.origin !== location.origin || event.source !== window || value?.from !== REQUEST ||
    typeof value.id !== 'string' || !['ping','connect','disconnect','resume','options'].includes(value.action)) return;
  try {
    const result = await chrome.runtime.sendMessage({
      channel:'app',action:value.action,token:value.token,username:value.username,
      batchId:value.batchId,platform:value.platform,
    });
    reply(value.id,result || { ok:false });
  } catch { reply(value.id,{ ok:false }); }
});
