// Where a menu goes on screen. Pure: imports nothing.
// At the pointer (x, y) it opens down and to the right; under an anchor, aligned to its left
// edge and above it when there is no room below; beside the item of a submenu's parent (beside),
// on its left when there is no room on the right. Always inside the viewport, `pad` from its edges.
export const MENU_PAD = 8;
export const MENU_GAP = 4;

const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), Math.max(lo, hi));

export function placeMenu({ x = 0, y = 0, width, height, vw, vh, anchor = null, beside = null, gap = MENU_GAP, pad = MENU_PAD }) {
  if (beside) {
    const room = beside.right + gap + width + pad <= vw;
    return { left: clamp(room ? beside.right + gap : beside.left - gap - width, pad, vw - pad - width), top: clamp(beside.top, pad, vh - pad - height) };
  }
  if (anchor) {
    const below = anchor.bottom + gap;
    return { left: clamp(anchor.left, pad, vw - pad - width), top: below + height + pad <= vh ? below : Math.max(pad, anchor.top - gap - height) };
  }
  return {
    left: clamp(x + width + pad <= vw ? x : x - width, pad, vw - pad - width),
    top: clamp(y + height + pad <= vh ? y : y - height, pad, vh - pad - height),
  };
}
