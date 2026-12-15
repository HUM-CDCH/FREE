/** Reveal a linked item without moving the workspace or an adjacent pane. */
export function scrollWithinPane(container: HTMLElement, element: HTMLElement | DOMRect) {
  const view = container.getBoundingClientRect(), target = element instanceof HTMLElement ? element.getBoundingClientRect() : element
  if (!view.width || !view.height) return
  // The pane's scroll-padding-top is the strip its floating toolbar covers: a target under it is not in view.
  const top = view.top + (parseFloat(getComputedStyle(container).scrollPaddingTop) || 0)
  if (target.top >= top && target.bottom <= view.bottom && target.left >= view.left && target.right <= view.right) return
  const deltaY = target.top - top - Math.max(8, (view.bottom - top - target.height) / 2)
  const deltaX = target.left - view.left - Math.max(0, (view.width - target.width) / 2)
  const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
  container.scrollTo({
    top: container.scrollTop + deltaY,
    left: container.scrollLeft + deltaX,
    // Long jumps land at once; only a short hop glides. This also avoids
    // competing with pdf.js rendering pages on the way to distant Evidence.
    behavior: reducedMotion || Math.abs(deltaY) > view.height || Math.abs(deltaX) > view.width ? 'auto' : 'smooth',
  })
}
