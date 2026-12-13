export function bindPairForm(form, request, onPaired) {
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const input = form.querySelector('input');
    const button = form.querySelector('button');
    const output = form.querySelector('output');
    if (button.disabled) return;
    button.disabled = true;
    output.textContent = '';
    try {
      const result = await request('/api/session/pair', {
        method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: input.value.trim() }),
      });
      const data = await result.json();
      if (!result.ok || !data.paired) throw new Error(data.error || '配对失败');
      onPaired();
    } catch (err) {
      output.textContent = err.message;
      input.select();
    } finally { button.disabled = false; }
  });
}

if (typeof document !== 'undefined') bindPairForm(document.getElementById('pair'), fetch, () => location.replace('/'));
