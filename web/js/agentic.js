// Agentic DLMM page (/agentic): the copy buttons on the code snippets.
import { toast } from './shell.js';

// select the snippet and copy it the old way: works where the Clipboard API is refused, and leaves the text selected
function selectAndCopy(el) {
  const range = document.createRange();
  range.selectNodeContents(el);
  const sel = window.getSelection();
  sel.removeAllRanges();
  sel.addRange(range);
  try { return document.execCommand('copy'); } catch { return false; }
}

for (const b of document.querySelectorAll('[data-copy]')) {
  b.addEventListener('click', async () => {
    const el = document.getElementById(b.dataset.copy);
    if (!el) return;
    let ok = false;
    try { await navigator.clipboard.writeText(el.textContent); ok = true; } catch { ok = selectAndCopy(el); }
    if (ok) {
      b.textContent = 'Copied';
      setTimeout(() => { b.textContent = 'Copy'; }, 1600);
    } else {
      selectAndCopy(el);
      toast('The text is selected: copy it with your keyboard');
    }
  });
}
