'use strict';

const { randomBytes } = require('node:crypto');
const path = require('node:path');
const { escapeHTML } = require('hexo-util');

const slugPattern = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const commands = hexo.extend.console;
const newPost = commands.get('new');

commands.register('new', newPost.desc, {
  ...newPost.options,
  options: [
    ...newPost.options.options,
    { name: '--url-slug <slug>', desc: 'Use an English path for a post or draft.' },
    { name: '--draft', desc: 'Create a draft.' }
  ]
}, function (args) {
  const { draft, ...options } = args;
  if (draft == null || draft === false) return newPost.call(this, options);

  // Hexo's CLI parser can consume the following title as the flag's value.
  const titleFromFlag = draft === true ? undefined : String(draft);
  if (options._.length > (titleFromFlag == null ? 1 : 0)) {
    throw new Error('使用 --draft 时只需提供一个标题，或用 hexo new draft "标题"。');
  }
  const filename = options.path || options.p;
  const title = titleFromFlag ?? options._[0] ?? (filename && path.basename(filename));
  if (!title) return newPost.call(this, options);
  return newPost.call(this, { ...options, _: ['draft', title] });
});

hexo.extend.filter.register('new_post_path', data => {
  const slug = data.urlSlug;
  delete data.urlSlug;
  if (slug != null) {
    if (data.layout === 'page' || data.permalink) {
      throw new Error('--url-slug 可用于文章和草稿，且不能与 --permalink 同时使用。');
    }
    if (typeof slug !== 'string' || !slugPattern.test(slug)) {
      throw new Error('--url-slug 应以小写英文字母开头，使用小写字母、数字和单个连字符，如 android-bootloader。');
    }
    data.permalink = `posts/${slug}/`;
  } else if (data.layout !== 'page' && !data.permalink) {
    data.permalink = `posts/post-${randomBytes(8).toString('hex')}/`;
  }
}, 5);

// Hexo prefixes explicit permalinks with a slash, but its generators use relative paths.
hexo.extend.filter.register('post_permalink', route => {
  if (typeof route === 'string' && route.startsWith('/posts/')) return route.slice(1);
}, 20);

hexo.extend.filter.register('before_generate', () => {
  hexo.locals.invalidate();
  const seen = new Map();
  const content = [...hexo.locals.get('posts').toArray(), ...hexo.locals.get('pages').toArray()];
  for (const item of content) {
    const route = hexo.route.format(item.path);
    if (seen.has(route)) throw new Error(`永久链接重复 ${route}（${seen.get(route)}、${item.source}）`);
    seen.set(route, item.source);
  }
});

function redirectPage(permalink) {
  const destination = new URL(permalink);
  const target = destination.pathname;
  if (hexo.config.pretty_urls.trailing_index && target.endsWith('/')) {
    destination.pathname += 'index.html';
  }
  return `<!doctype html>
<html lang="zh-CN">
<meta charset="utf-8">
<title>文章地址已更新</title>
<link rel="canonical" href="${escapeHTML(destination.href)}">
<script>window.location.replace(${JSON.stringify(target)} + window.location.search + window.location.hash);</script>
<noscript><meta http-equiv="refresh" content="0;url=${escapeHTML(target)}"></noscript>
<p>文章地址已更新。<a href="${escapeHTML(target)}">打开文章</a></p>
</html>
`;
}

function postAssetRoute(asset) {
  const original = asset.path;
  if (!asset.renderable || !hexo.render.isRenderable(original)) return original;
  return original.slice(0, -path.extname(original).length) + `.${hexo.render.getOutput(original)}`;
}

hexo.extend.filter.register('after_generate', () => {
  const route = hexo.route;
  const existing = new Set(route.list());
  const aliases = new Map();

  function addAlias(name, data) {
    const key = route.format(name);
    if (existing.has(key) || aliases.has(key)) throw new Error(`旧链接与其他页面或资源重复 ${key}`);
    aliases.set(key, data);
  }

  for (const post of hexo.locals.get('posts').toArray()) {
    if (post.redirect_from == null) continue;
    if (!Array.isArray(post.redirect_from)) throw new Error(`${post.source} 的 redirect_from 应为路径列表`);
    const prefix = route.format(post.path).replace(/index\.html$/, '');
    const assets = hexo.model('PostAsset').find({ post: post._id }).toArray()
      .map(postAssetRoute).map(name => route.format(name))
      .filter(name => name.startsWith(prefix) && existing.has(name));

    for (const oldPath of post.redirect_from) {
      if (typeof oldPath !== 'string' || !/^posts\/(?:[^/\\?#]+\/)+$/.test(oldPath) ||
          oldPath.split('/').some(segment => segment === '.' || segment === '..')) {
        throw new Error(`${post.source} 中的旧链接应位于 posts/ 下并以斜杠结尾`);
      }
      addAlias(oldPath, redirectPage(post.permalink));
      for (const asset of assets) {
        addAlias(oldPath + asset.slice(prefix.length), () => route.get(asset));
      }
    }
  }

  for (const [name, data] of aliases) route.set(name, data);
});
