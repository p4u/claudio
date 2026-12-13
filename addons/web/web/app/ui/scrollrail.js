// A terminal's scrollbar, right of its grid: top and bottom buttons around a track. Over a
// buffer the thumb is its scrollbar; over an app (claude's fullscreen renderer) nothing tells
// where the app is, so the thumb is a lever: dragged away from the middle it scrolls, faster the
// further, and springs back. The track pages either way. "Latest" shows while scrolled up.
import { html } from 'htm/preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { settings } from '../settings.js';
import { thumb, lineAt } from '../scroll.js';

const LEVER = 0.3; // the lever's share of the track
const LEVER_RATE = 120; // lines a second at full throw

const TIP = {
  buffer: 'Scrollback: drag the thumb, click the track to page (Shift+PageUp/PageDown)',
  app: 'The app scrolls itself: drag the lever up or down, click the track to page (Shift+PageUp/PageDown)',
  keys: 'Click the track to page: it sends PageUp/PageDown',
  none: 'Nothing to scroll yet',
};

export function ScrollRail({ h }) {
  const track = useRef(null);
  const lv = useRef(null); // the lever being pulled: { y0, dy, carry, timer }
  const [drag, setDrag] = useState(null); // { y0, top0 } for the thumb, { dy } for the lever
  const [, relayout] = useState(0);
  useEffect(() => {
    const ro = track.current && new ResizeObserver(() => relayout((n) => n + 1));
    ro?.observe(track.current);
    return () => { ro?.disconnect(); clearInterval(lv.current?.timer); };
  }, [!!track.current]);
  const st = h.scroll.value;
  const pref = settings.value.scrollbar;
  if (pref === 'off') return null;
  const lever = st.mode === 'app' || st.mode === 'keys';
  const hidden = pref === 'auto' && st.mode === 'none';
  const px = track.current?.clientHeight ?? 0;
  const room = (px * (1 - LEVER)) / 2; // the lever's throw each way
  const g = lever ? { height: px * LEVER, top: room + (drag?.dy ?? 0) } : thumb(st, px);

  const down = (e) => {
    if (e.button !== 0 || st.mode === 'none') return;
    e.preventDefault();
    const y = e.clientY - track.current.getBoundingClientRect().top;
    if (y < g.top || y > g.top + g.height) { h.scrollPage(y < g.top ? -1 : 1); return; }
    e.currentTarget.setPointerCapture(e.pointerId);
    if (!lever) { setDrag({ y0: e.clientY, top0: g.top }); return; }
    // Lines at a rate set by how far the lever is pulled, squared for a fine start.
    const d = { y0: e.clientY, dy: 0, carry: 0, timer: 0 };
    d.timer = setInterval(() => {
      const t = room ? d.dy / room : 0;
      d.carry += (t * Math.abs(t) * LEVER_RATE) / 20;
      const n = Math.trunc(d.carry);
      d.carry -= n;
      if (n) h.scrollBy(n);
    }, 50);
    lv.current = d;
    setDrag({ dy: 0 });
  };
  const move = (e) => {
    if (!drag) return;
    if (lv.current) {
      lv.current.dy = Math.max(-room, Math.min(room, e.clientY - lv.current.y0));
      setDrag({ dy: lv.current.dy });
    } else {
      h.scrollToLine(lineAt(drag.top0 + e.clientY - drag.y0, px, g.height, st.baseY));
    }
  };
  const up = () => { clearInterval(lv.current?.timer); lv.current = null; setDrag(null); };

  return html`
    <div class="scroll-rail" data-testid="scroll-rail" data-mode=${st.mode} data-hidden=${hidden} data-drag=${!!drag} title=${TIP[st.mode]}>
      <button type="button" class="sr-btn" data-testid="scroll-top" tabindex="-1" disabled=${st.mode === 'none'}
        title="To the top" onClick=${() => h.scrollEdge(-1)}>⤒</button>
      <div class="sr-track" ref=${track} onPointerDown=${down} onPointerMove=${move} onPointerUp=${up} onPointerCancel=${up}>
        ${px && st.mode !== 'none' ? html`<div class="sr-thumb" data-testid="scroll-thumb" data-lever=${lever}
          style=${`top:${g.top}px;height:${g.height}px`}></div>` : null}
      </div>
      <button type="button" class="sr-btn" data-testid="scroll-bottom" tabindex="-1" disabled=${st.mode === 'none'}
        title="To the latest" onClick=${() => h.scrollEdge(1)}>⤓</button>
    </div>
    ${st.below > 0 ? html`<button type="button" class="scroll-latest" data-testid="scroll-latest" tabindex="-1"
      onClick=${() => h.scrollEdge(1)}>↓ ${st.mode === 'buffer' ? `${st.below} lines below` : 'latest'}</button>` : null}`;
}
