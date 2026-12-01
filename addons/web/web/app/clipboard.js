// Copying to the clipboard. The browser's clipboard API when the page may use it (a secure
// context that holds the focus), else a hidden textarea and execCommand('copy'). Resolves with
// whether the text is on the clipboard: a copy that fails is never silent (the caller says so).
export async function copyText(text) {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch { /* refused: the fallback */ }
  }
  const had = document.activeElement;
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', ''); // no keyboard on phones
  ta.style.cssText = 'position:fixed;top:0;left:0;width:1px;height:1px;opacity:0';
  document.body.append(ta);
  ta.select();
  ta.setSelectionRange(0, ta.value.length);
  let ok = false;
  try { ok = document.execCommand('copy'); } catch { ok = false; }
  ta.remove();
  if (had instanceof HTMLElement) had.focus({ preventScroll: true });
  return ok;
}

// What a terminal selection puts on the clipboard: xterm pads a selected line to the terminal's
// width and a drag past the text takes empty rows, so trailing blanks and blank lines at the end
// go (the indentation at the start of each line stays). xterm's CRLF (Windows) becomes LF.
export function trimSelection(text) {
  return text.replace(/\r\n/g, '\n').split('\n').map((line) => line.replace(/[ \t]+$/, '')).join('\n').replace(/\n+$/, '');
}
