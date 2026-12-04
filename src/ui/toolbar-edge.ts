// The toolbar is a horizontal scroller below its own width: what does not fit lies past the right
// edge. While something does, the edge is marked (`overflow-end`) and the stylesheet fades it into
// the bar, so the cut reads as more to scroll to rather than as the toolbar's end.

/** Keep `overflow-end` on `bar` while its content runs past its right edge. */
export function watchToolbarEdge(bar: HTMLElement): void {
  const sync = (): void => {
    bar.classList.toggle("overflow-end", bar.scrollLeft + bar.clientWidth < bar.scrollWidth - 1);
  };
  bar.addEventListener("scroll", sync, { passive: true });
  // The children as well as the bar: a language switch, the Live sync tally or a control the build
  // shows changes how wide the content is without changing the bar's own box.
  if (typeof ResizeObserver !== "undefined") {
    const watch = new ResizeObserver(sync);
    watch.observe(bar);
    for (const child of bar.children) watch.observe(child);
  }
  sync();
}
