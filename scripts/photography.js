'use strict';

const { createReadStream } = require('node:fs');
const { readFile, stat } = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const sharp = require('sharp');
const { ExifTool } = require('exiftool-vendored');

const galleryPath = 'photography/';
const imagePath = 'img/photography/';
const idPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const filePattern = /^[a-z0-9][a-z0-9._-]*\.[a-z0-9]+$/i;
const webImage = /\.(?:avif|gif|jpe?g|png|webp)$/i;
const previewWidths = [480, 960, 1600];
const cache = new Map();
let notes = [];

// Hexo prefixes explicit permalinks with a slash. Generators consume relative paths.
hexo.extend.filter.register('post_permalink', route => {
  if (typeof route === 'string' && route.startsWith('/photography/')) return route.slice(1);
}, 20);

function escape(value) {
  return String(value).replace(/[&<>"']/g, char => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[char]);
}

function localUrl(route) {
  const root = (hexo.config.root || '/').replace(/\/+$/, '');
  return `${root}/${route.replace(/^\/+/, '')}`;
}

function absoluteUrl(route) {
  return new URL(route.replace(/^\/+/, ''), `${hexo.config.url.replace(/\/+$/, '')}/`).href;
}

function canonical(route) {
  if (!hexo.config.pretty_urls.trailing_index) {
    route = route.replace(/index\.html$/, '');
  } else if (route.endsWith('/') || !route) {
    route += 'index.html';
  }
  if (!hexo.config.pretty_urls.trailing_html && !route.endsWith('index.html')) {
    route = route.replace(/\.html$/, '');
  }
  return absoluteUrl(route);
}

function shareImage(photo) {
  return webImage.test(photo.original) ? photo.original : photo.derivatives.at(-1).route;
}

function integer(value, min, max, fallback, name) {
  if (value == null) return fallback;
  if (!/^\d+$/.test(String(value)) || Number(value) < min || Number(value) > max) {
    throw new Error(`${name} 应为 ${min} 到 ${max} 的整数`);
  }
  return Number(value);
}

function tiling(options = {}) {
  const span = integer(options.span, 1, 4, 1, 'tile.span');
  const mobileSpan = integer(options.mobile_span, 1, 2, 1, 'tile.mobile_span');
  const ratio = options.ratio == null ? 'auto' : String(options.ratio);
  const position = options.position == null ? '50% 50%' : String(options.position);
  const fit = options.fit ?? 'cover';
  if (ratio !== 'auto' && !/^[1-9]\d{0,2}\s*\/\s*[1-9]\d{0,2}$/.test(ratio)) {
    throw new Error('tile.ratio 应为 auto 或宽高比，例如 4/3');
  }
  if (!/^(?:100|[1-9]?\d)% (?:100|[1-9]?\d)%$/.test(position)) {
    throw new Error('tile.position 应为两个百分数，例如 60% 35%');
  }
  if (!['cover', 'contain'].includes(fit)) throw new Error('tile.fit 应为 cover 或 contain');
  return { span, mobileSpan, ratio, position, fit };
}

async function readPhoto(slug, key, input, exiftool) {
  if (!idPattern.test(key) || !input || !filePattern.test(input.file || '') ||
      (input.preview && !filePattern.test(input.preview)) || typeof input.alt !== 'string' || !input.alt.trim()) {
    throw new Error(`照片 ${key} 需要合法的名称、file 和 alt，preview 可选`);
  }
  const folder = `${imagePath}${slug}/`;
  const original = folder + input.file;
  const originalFile = path.join(hexo.source_dir, original);
  const previewRoute = folder + (input.preview || input.file);
  const previewFile = path.join(hexo.source_dir, previewRoute);
  const [originalInfo, previewInfo] = await Promise.all([stat(originalFile), stat(previewFile)]);
  const signature = [original, originalInfo.size, originalInfo.mtimeMs, previewRoute,
    previewInfo.size, previewInfo.mtimeMs].join('|');
  let asset = cache.get(signature);
  if (!asset) {
    const inputImage = sharp(previewFile);
    const [geometry, tags, previewBytes] = await Promise.all([
      inputImage.metadata(),
      exiftool.readRaw(originalFile, {
        readArgs: ['-G0:1:4', '-a', '-u', '-U', '-struct', '-api', 'RequestAll=3']
      }),
      readFile(previewFile)
    ]);
    if (tags.errors?.length) throw new Error(`ExifTool: ${tags.errors.join('; ')}`);
    for (const warning of tags.warnings || []) hexo.log.warn(`${original}: ${warning}`);

    const hash = createHash('sha256').update('sharp-webp-86-v1').update(previewBytes).digest('hex').slice(0, 16);
    const { width, height } = geometry.autoOrient;
    const widths = [...new Set(previewWidths.map(size => Math.min(size, width)))];
    const derivatives = await Promise.all(widths.map(async size => ({
      width: size,
      route: `${imagePath}preview/${slug}/${hash}-${size}.webp`,
      data: await inputImage.clone().autoOrient().resize({ width: size }).webp({ quality: 86 }).toBuffer()
    })));
    const metadata = Object.entries(tags).filter(([tag]) =>
      tag.includes(':') && !/^(?:ExifTool|File:System):/.test(tag)
    );
    asset = { original, originalFile, size: originalInfo.size, width, height, derivatives, metadata };
    cache.set(signature, asset);
  }
  return { ...asset, signature, key, alt: input.alt, caption: input.caption || '' };
}

hexo.extend.filter.register('before_generate', async () => {
  hexo.locals.invalidate();
  const posts = hexo.locals.get('posts').sort('-date').toArray();
  const photoPosts = posts.filter(post => post.photography);
  const exiftool = new ExifTool({ maxProcs: 2, spawnTimeoutMillis: 15000, taskTimeoutMillis: 30000 });
  const used = new Set();
  const slugs = new Set();
  const nextNotes = [];
  try {
    for (const post of photoPosts) {
      const config = post.photography;
      const match = /^\/?photography\/([^/]+)\/(?:index\.html)?$/.exec(post.path);
      if (!match || !idPattern.test(match[1]) || !config.kind?.trim() || !post.description?.trim()) {
        throw new Error(`${post.source}: 摄影 permalink (${post.path}) 应为 /photography/<slug>/，并设置 photography.kind 和 description`);
      }
      const [, slug] = match;
      if (slugs.has(slug)) throw new Error(`${post.source}: 摄影路径重复 ${slug}`);
      slugs.add(slug);
      const photos = new Map();
      for (const [key, photo] of Object.entries(config.photos || {})) {
        try {
          const asset = await readPhoto(slug, key, photo, exiftool);
          photos.set(key, asset);
          used.add(asset.signature);
        } catch (error) {
          throw new Error(`${post.source} 的照片 ${key}: ${error.message}`, { cause: error });
        }
      }
      const cover = photos.get(config.cover);
      if (!cover) throw new Error(`${post.source}: photography.cover 必须指向 photos 中的键`);
      post.cover = localUrl(cover.derivatives.at(-1).route);
      post.cover_type = 'img';
      nextNotes.push({
        post, slug, photos, cover, kind: config.kind.trim(), tile: tiling(config.tile),
        featured: config.featured === true, sample: config.sample === true,
        order: integer(config.order, 0, 100000, 100000, 'photography.order')
      });
    }
    nextNotes.sort((a, b) => a.order - b.order);
    notes = nextNotes;
    for (const key of cache.keys()) if (!used.has(key)) cache.delete(key);
  } finally {
    await exiftool.end();
  }
});

hexo.extend.tag.register('photo', ([key, span, align]) => {
  if (!idPattern.test(key || '')) throw new Error('photo 标签需要照片键');
  if (align && !['start', 'center', 'end', 'wide'].includes(align)) {
    throw new Error('photo 对齐方式应为 start、center、end 或 wide');
  }
  return `<div data-photo-ref="${key}" data-photo-span="${integer(span, 1, 4, 1, 'photo span')}" data-photo-align="${align || 'center'}"></div>`;
});

hexo.extend.tag.register('photo_grid', ([columns], content) => {
  const count = integer(columns, 1, 4, 2, 'photo_grid columns');
  return `<div class="photo-story-grid" style="--photo-columns:${count}">${content}</div>`;
}, { ends: true });

function picture(photo, { priority = false, sizes, className = '' }) {
  const [first] = photo.derivatives;
  const srcset = photo.derivatives.map(asset => `${localUrl(asset.route)} ${asset.width}w`).join(', ');
  return `<img class="no-lightbox ${className}" src="${localUrl(first.route)}" srcset="${srcset}" sizes="${sizes}" width="${photo.width}" height="${photo.height}" alt="${escape(photo.alt)}" decoding="async" loading="${priority ? 'eager' : 'lazy'}"${priority ? ' fetchpriority="high"' : ''}>`;
}

function metadataPanel(photo) {
  const groups = new Map();
  for (const [name, value] of photo.metadata) {
    const parts = name.split(':');
    const label = parts.pop();
    const group = parts.join(' / ');
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group).push([label, value]);
  }
  const hasExif = [...groups.keys()].some(group => /^(?:EXIF|MakerNotes)(?: |$)/.test(group));
  const tables = [...groups].map(([group, values]) => `<section><h4>${escape(group)}</h4><dl>${values.map(([tag, value]) => {
    const display = value !== null && typeof value === 'object' ? JSON.stringify(value, null, 2) : String(value);
    return `<div data-exif-row><dt>${escape(tag)}</dt><dd>${escape(display)}</dd></div>`;
  }).join('')}</dl></section>`).join('');
  return `<details class="photo-exif"${hasExif ? '' : ' data-exif-empty'}>
    <summary>EXIF 与原件元数据 <span>${hasExif ? `${photo.metadata.length} 项` : '无 EXIF'}</span></summary>
    <div class="photo-exif-content">${hasExif ? '' : '<p>原件没有可读取的相机 EXIF。以下是可读取的文件和图像元数据。</p>'}${tables}</div>
  </details>`;
}

function figure(photo, span, align) {
  const original = localUrl(photo.original);
  const isWeb = webImage.test(photo.original);
  const large = isWeb ? original : localUrl(photo.derivatives.at(-1).route);
  const size = photo.size >= 1024 * 1024 ? `${(photo.size / 1024 ** 2).toFixed(1)} MB` : `${Math.ceil(photo.size / 1024)} KB`;
  return `<figure class="photo-figure photo-align-${align}" style="--photo-span:${span}">
    <a class="photo-figure-image" href="${large}" data-photo-open>
      ${picture(photo, { sizes: '(max-width: 720px) 96vw, 1050px' })}
    </a>
    <figcaption><span>${escape(photo.caption)}</span><span class="photo-file-actions">
      <a href="${large}" data-photo-open>${isWeb ? '查看原图' : '查看预览大图'}</a>
      <a href="${original}" download>下载原件 · ${size}</a>
    </span></figcaption>
    ${metadataPanel(photo)}
  </figure>`;
}

function entryCard(note, featured = false) {
  const { post, cover, kind, tile, sample } = note;
  const route = localUrl(post.path.replace(/index\.html$/, ''));
  const date = post.date.format('YYYY-MM-DD');
  const style = `--tile-span:${tile.span};--tile-mobile-span:${tile.mobileSpan};--tile-ratio:${tile.ratio};--tile-position:${tile.position};--tile-fit:${tile.fit}`;
  const image = picture(cover, { priority: featured, sizes: featured ? '100vw' : '(max-width: 650px) 50vw, (max-width: 920px) 45vw, 32vw' });
  return `<article class="photo-card${featured ? ' photo-feature' : ''}" data-photo-card data-kind="${escape(kind)}" style="${style}">
    <a class="photo-card-link" href="${escape(route)}">
      <div class="photo-cover">${image}</div>
      <div class="photo-card-copy">
        <div class="photo-card-meta"><span>${escape(kind)}${sample ? ' · 示例' : ''}</span><time datetime="${date}">${date.replace(/-/g, '.')}</time></div>
        <h2>${escape(post.title)}</h2>
        <p>${escape(post.description)}</p>
        <span class="photo-card-action">阅读笔记 <span aria-hidden="true">↗</span></span>
      </div>
    </a>
  </article>`;
}

function gallery() {
  const lead = notes.find(note => note.featured) || notes[0];
  const remaining = notes.filter(note => note !== lead);
  const kinds = [...new Set(notes.map(note => note.kind))];
  const home = localUrl(galleryPath);
  return `<section class="photo-gallery" data-photo-gallery>
    <header class="photo-profile">
      <div><span class="photo-byline">${escape(hexo.config.author)} / 摄影笔记</span><h1>摄影</h1></div>
      <p>旅行影像、布光图解与调色过程。</p>
    </header>
    <nav class="photo-filters" aria-label="摄影笔记类型" hidden>
      <a href="${home}" data-photo-filter="" aria-current="true">全部</a>
      ${kinds.map(kind => `<a href="${home}?kind=${encodeURIComponent(kind)}" data-photo-filter="${escape(kind)}">${escape(kind)}</a>`).join('')}
    </nav>
    ${lead ? entryCard(lead, true) : '<p class="photo-empty">摄影笔记将在这里更新。</p>'}
    <div class="photo-masonry">${remaining.map(note => entryCard(note)).join('')}</div>
    <p class="photo-empty" data-photo-empty hidden>这个类型还没有笔记。</p>
  </section>`;
}

hexo.extend.filter.register('template_locals', locals => {
  const { page } = locals;
  if (page.type === 'photo-gallery') page.content = gallery();
  if (!page.photography || page.layout !== 'post') return;
  const note = notes.find(item => item.post.path === page.path);
  if (!note) return;
  page.cover = localUrl(shareImage(note.cover));
  page.cover_type = 'img';
  page.type = 'photo-note';
  page.aside = false;
  const refs = /<div data-photo-ref="([a-z\d-]+)" data-photo-span="([1-4])" data-photo-align="([a-z]+)"><\/div>/g;
  const inline = page.content.replace(refs, (_match, key, span, align) => {
    const photo = note.photos.get(key);
    if (!photo) throw new Error(`${page.source}: photo 标签引用了未声明的照片 ${key}`);
    return figure(photo, span, align);
  });
  const hasCover = page.content.includes(`data-photo-ref="${note.cover.key}"`);
  const extra = [...note.photos.values()]
    .filter(photo => photo !== note.cover && !page.content.includes(`data-photo-ref="${photo.key}"`))
    .map(photo => figure(photo, 1, 'center')).join('');
  page.content = `<div class="photo-story" data-photo-story>
    <div class="photo-story-nav"><a href="${localUrl(galleryPath)}">← 摄影笔记</a><span>${escape(note.kind)}${note.sample ? ' · 示例' : ''}</span></div>
    ${hasCover ? '' : figure(note.cover, 1, 'wide')}${inline}${extra}
  </div>`;
});

hexo.extend.generator.register('photography', ({ posts, pages }) => {
  const photos = notes.flatMap(note => [...note.photos.values()]);
  const assets = photos.flatMap(photo => [
    [photo.original, () => createReadStream(photo.originalFile)],
    ...photo.derivatives.map(asset => [asset.route, asset.data])
  ]);
  const routes = [...new Map(assets)]
    .map(([path, data]) => ({ path, data }));
  const images = new Map(notes.map(note => [note.post.path, [...note.photos.values()].map(photo =>
    absoluteUrl(shareImage(photo))
  )]));
  const sitemap = new Map([[canonical(''), '<loc>' + escape(canonical('')) + '</loc>']]);
  for (const item of [...posts.toArray(), ...pages.toArray()]) {
    if (!item.layout || item.layout === 'false' || item.type === '404' || item.path === '404.html' ||
        item.noindex || !/\/(?:index\.html)?$|\.html$/.test(item.path)) continue;
    const url = canonical(item.path);
    const modified = (item.updated || item.date)?.format('YYYY-MM-DD');
    const imageList = (images.get(item.path) || []).map(image =>
      `<image:image><image:loc>${escape(image)}</image:loc></image:image>`
    ).join('');
    sitemap.set(url, `<loc>${escape(url)}</loc>${modified ? `<lastmod>${modified}</lastmod>` : ''}${imageList}`);
  }
  routes.push({ path: 'sitemap.xml', data: '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:image="http://www.google.com/schemas/sitemap-image/1.1">\n' +
    [...sitemap.values()].map(data => `<url>${data}</url>`).join('\n') + '\n</urlset>\n' });
  routes.push({ path: 'robots.txt', data: `User-agent: *\nAllow: /\nSitemap: ${absoluteUrl('sitemap.xml')}\n` });
  return routes;
});
