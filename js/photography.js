(() => {
  'use strict';

  const gallery = document.querySelector('[data-photo-gallery]');
  if (gallery) {
    const grid = gallery.querySelector('.photo-masonry');
    const cards = [...gallery.querySelectorAll('[data-photo-card]')];
    const filters = [...gallery.querySelectorAll('[data-photo-filter]')];
    let pending = 0;

    function pack() {
      if (pending || !window.ResizeObserver) return;
      pending = requestAnimationFrame(() => {
        pending = 0;
        grid.classList.add('is-packed');
        const row = parseFloat(getComputedStyle(grid).gridAutoRows);
        const gap = parseFloat(getComputedStyle(grid).columnGap);
        const visible = [...grid.children].filter(card => !card.hidden);
        const heights = visible.map(card => card.getBoundingClientRect().height);
        visible.forEach((card, index) => {
          card.style.setProperty('--tile-rows', Math.ceil((heights[index] + gap) / row));
        });
      });
    }

    function applyFilter() {
      const kind = new URLSearchParams(location.search).get('kind') || '';
      for (const filter of filters) {
        if (filter.dataset.photoFilter === kind) filter.setAttribute('aria-current', 'true');
        else filter.removeAttribute('aria-current');
      }
      for (const card of cards) card.hidden = Boolean(kind && card.dataset.kind !== kind);
      gallery.querySelector('[data-photo-empty]').hidden = !kind || cards.some(card => !card.hidden);
      pack();
    }

    for (const filter of filters) {
      filter.addEventListener('click', event => {
        if (event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        if (location.href !== filter.href) history.pushState(null, '', filter.href);
        applyFilter();
      });
    }
    gallery.querySelector('.photo-filters').hidden = false;
    window.addEventListener('popstate', applyFilter);
    if (window.ResizeObserver) {
      const observer = new ResizeObserver(pack);
      for (const card of grid.children) observer.observe(card);
    }
    applyFilter();
  }

  const story = document.querySelector('[data-photo-story]');
  if (!story || !window.HTMLDialogElement?.prototype.showModal) return;

  const viewer = document.createElement('dialog');
  viewer.className = 'photo-viewer';
  viewer.setAttribute('aria-label', '摄影大图查看器');
  viewer.innerHTML = `
    <div class="photo-viewer-controls">
      <button type="button" data-photo-zoom aria-pressed="false">100% 像素</button>
      <a data-photo-file download>下载原件</a>
      <form method="dialog"><button type="submit" autofocus>关闭</button></form>
    </div>
    <p class="photo-viewer-status" role="status" hidden></p>
    <img class="photo-viewer-image" alt="" hidden>`;
  document.body.append(viewer);

  const zoom = viewer.querySelector('[data-photo-zoom]');
  const photo = viewer.querySelector('img');
  const status = viewer.querySelector('[role=status]');
  const download = viewer.querySelector('[data-photo-file]');

  function setZoom(expanded) {
    viewer.classList.toggle('is-zoomed', expanded);
    zoom.setAttribute('aria-pressed', String(expanded));
    zoom.textContent = expanded ? '适合窗口' : '100% 像素';
  }

  zoom.addEventListener('click', () => setZoom(!viewer.classList.contains('is-zoomed')));
  photo.addEventListener('load', () => {
    if (!viewer.open) return;
    status.hidden = true;
    photo.hidden = false;
  });
  photo.addEventListener('error', () => {
    if (!viewer.open) return;
    status.textContent = '图片加载失败，可以使用下载链接获取原件。';
  });
  viewer.addEventListener('click', event => { if (event.target === viewer) viewer.close(); });
  viewer.addEventListener('close', () => { photo.removeAttribute('src'); });

  story.addEventListener('click', event => {
    const linked = event.target.closest('[data-photo-open]');
    if (!linked || event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    const figure = linked.closest('figure');
    photo.alt = figure.querySelector('img').alt;
    photo.hidden = true;
    download.href = figure.querySelector('[download]').href;
    status.textContent = '正在加载图片…';
    status.hidden = false;
    setZoom(false);
    viewer.showModal();
    viewer.scrollTo(0, 0);
    photo.src = linked.href;
  });
})();
