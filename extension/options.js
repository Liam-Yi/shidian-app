const form = document.querySelector('#settings');
const input = document.querySelector('#max-items');
const button = form.querySelector('button');
const status = document.querySelector('#status');

async function loadSettings() {
  input.disabled = button.disabled = true;
  try {
    const {maxItems} = await chrome.storage.local.get('maxItems');
    if (Number.isInteger(maxItems) && maxItems >= Number(input.min) && maxItems <= Number(input.max)) input.value = maxItems;
  } catch {
    status.textContent = '设置读取失败，刷新后再试。';
  } finally {
    input.disabled = button.disabled = false;
  }
}

form.addEventListener('input', () => { status.textContent = ''; });
form.addEventListener('submit', async event => {
  event.preventDefault();
  button.disabled = true;
  try {
    await chrome.storage.local.set({maxItems:input.valueAsNumber});
    status.textContent = '已保存，下次同步生效。';
  } catch {
    status.textContent = '暂时无法保存，请重试。';
  } finally {
    button.disabled = false;
  }
});
loadSettings();
