# 摄影笔记维护指南

摄影主页是 `/photography/`，每篇笔记有独立地址 `/photography/<slug>/`。导航入口位于「分类」和「关于」之间。摄影笔记仍是 Hexo 正式文章，可以进入首页、归档、分类和站内搜索。

## 文件位置

| 文件 | 用途 |
| --- | --- |
| `source/_posts/photography/<slug>.md` | 笔记标题、正文、封面和图片说明 |
| `source/img/photography/<slug>/` | 发布用原件及可选的预览源图 |
| `source/photography/index.md` | 摄影入口的标题和搜索摘要 |
| `scripts/photography.js` | 构建封面墙，生成响应式图片、元数据面板与站点地图 |
| `source/css/photography.css`、`source/js/photography.js` | 瀑布流、筛选和原图查看器 |

## 新增一篇笔记

1. 选一个稳定的英文短名，如 `west-lake-after-rain`。使用小写字母、数字和连字符。
2. 把要公开的照片原件复制到 `source/img/photography/west-lake-after-rain/`。使用带扩展名的英文文件名，如 `lake-dawn.jpg`。上传时提交这个目录里的文件以及笔记 Markdown。
3. 创建 `source/_posts/photography/west-lake-after-rain.md`。在 `photos` 中登记每张图，给封面指定其中一个键。

```markdown
---
title: 雨后西湖的第一束光
description: 记录雨后西湖湖面反光、柳树剪影与清晨测光的取景过程。
date: 2026-12-02 08:00:00
updated: 2026-12-02 08:00:00
permalink: /photography/west-lake-after-rain/
categories: [摄影]
tags: [杭州, 西湖, 风光摄影]
top_img: false
photography:
  kind: 游记
  cover: dawn
  tile:
    span: 2
    mobile_span: 1
    ratio: '4/3'
    position: '60% 40%'
  photos:
    dawn:
      file: lake-dawn.jpg
      alt: 清晨的西湖水面映出远山，右侧柳树垂向水面
      caption: 日出后几分钟，湖面反光逐渐变亮。
    shoreline:
      file: shoreline.jpg
      alt: 近处石阶、积水和倒映的柳树枝
      caption: 沿岸细节。
---

这段写给读者，交代拍摄地点、这组图的主题和观察重点。

{% photo dawn 1 wide %}

## 雨后的反光怎么拍

在这里记录现场判断、取景过程与后期调整。

{% photo shoreline 1 end %}
```

`description` 会成为摄影卡片摘要和分享描述。用具体地名、题材或方法准确描述文章。`kind` 是摄影页筛选类型，可使用「游记」「布光图解」「调色教程」，也可以直接添加自己的类型。草稿可以先放到 `source/_drafts/`，准备好后将 Markdown 移入正式目录。站点只生成正式摄影笔记中登记的原件。仓库本身也是公开的，待公开的图片与正文一起提交。

## 排版封面墙与图文

| 选项 | 用法 |
| --- | --- |
| `featured: true` | 让笔记优先成为首屏大图。多个候选时取排序后的第一篇 |
| `order: 10` | 数字小的笔记优先。同一个值按发布时间倒序 |
| `tile.span: 2` | 桌面卡片跨两列，可设 `1` 到 `4` |
| `tile.mobile_span: 1` | 手机跨一列，可设 `1` 或 `2` |
| `tile.ratio: '3/4'` | 自定卡片封面宽高比，`auto` 用预览图天然比例 |
| `tile.position: '55% 30%'` | 封面裁切焦点，依次为横向和纵向百分比 |
| `tile.fit: contain` | 在卡片里显示整张封面。默认 `cover` 会填满卡片 |

正文可以直接写 Markdown，包括段落、标题、引用、表格和代码。用 `{% photo 键 列宽 对齐 %}` 插入带图注、原件和元数据的图片。对齐可选 `start`（靠左）、`center`（默认）、`end`（靠右）、`wide`（正文区域的整宽）。未插入的封面会上移到正文开头，其他未插入的照片会在正文末尾出现。

`photo_grid` 可以用在正文任何位置。它接受 `1` 到 `4` 列，照片的第二个参数是在该分组里的跨列数。下面是一张大图配一张细节图的示例。

```markdown
{% photo_grid 3 %}
{% photo dawn 2 wide %}
{% photo shoreline 1 center %}
{% endphoto_grid %}
```

窄屏分组会收窄为两列，极窄时为一列。更多构图可以组合多个分组，在它们之间插入正文，以不同的节奏呈现游记、布光对比和调色前后。

## 原件、预览和 EXIF

构建使用 Sharp 按原件的方向生成最多三档 WebP 预览。封面和正文默认加载适合当前窗口的预览。对于 JPEG、PNG、WebP、AVIF 和 GIF，点击「查看原图」直接打开原件，可切换到 100% 像素。下载链接始终指向提交到仓库的原件，直接保留其分辨率、压缩数据和元数据。

RAW、HEIC 等浏览器难以直接显示的文件，可以给 `photos` 里的原件指定同目录下的 JPEG 预览。

```yaml
lake-raw:
  file: lake-dawn.nef
  preview: lake-dawn-preview.jpg
  alt: 雨后清晨的湖面和远山
  caption: 原件可下载，预览以相机原始比例导出。
```

每张图的 EXIF 面板直接从 `file` 读取元数据，以 ExifTool 可解码的字段为准。相机、镜头、曝光、时间、GPS、厂商字段和同名字段会按组展示。无法解释的二进制数据会保留其标记，完整字节随原件下载。生成图片或去过元数据的图片仍可发布，面板会标明原件无可读取的相机 EXIF。发布文件中已有的 GPS、时间和设备标识也会公开，需要保密的字段请先从准备用于发布的副本中移除。可核对 [ExifTool 的字段与分组说明](https://exiftool.org/exiftool_pod.html)。

## 更新和核验

1. 改标题、正文、图注和排版时，更新 Markdown 的 `updated`。保留 `permalink`，原有文章链接和搜索地址继续有效。
2. 更新一张原件时，可以更换对应的 `file`。若使用独立 `preview`，同时更新预览。新内容会生成新的响应式预览地址。增删照片时同步修改 `photos` 和正文引用。如要替换首屏摄影笔记，调整 `featured` 与 `order`。
3. 同步依赖并构建。建议使用 Node.js 24 LTS。Linux 和 macOS 构建机还需要系统的 Perl 供 ExifTool 使用，Windows 使用随 npm 包安装的可执行程序。

```powershell
npm ci
npm run clean
npm run build
npm run server
```

预览 `http://localhost:4000/photography/`。在手机和桌面宽度查看卡片、类型筛选、长文、全尺寸图片和 EXIF 面板。下载原件可用 `Get-FileHash` 比较原件和下载文件。提交本篇 Markdown 和对应图片后，依照现有 GUIDE 发布到 `gh-pages`。工作区还有其他未发布文章时，从已提交的源码另行构建。参见 [现有站点发布流程](FRONTEND-CUSTOMIZATION-GUIDE.md#13-发布到-gh-pages)。

## 让搜索引擎发现摄影图文

摄影主页以 HTML 链接串起所有文章。每篇文章生成可独立访问的静态正文、canonical 地址、分享元信息和 `BlogPosting` 结构化数据。构建同时更新 `/sitemap.xml`，包含摄影笔记及其图片。`/robots.txt` 会指向站点地图。关闭 JavaScript 时，爬虫和读者仍可打开正文、图片与原件链接。

发布后可以在 Google Search Console 的站点地图页面提交 `https://aibernard.github.io/sitemap.xml`，并通过网址检查查看单篇的收录状态。Google 独立决定抓取日期、收录和排名。参见 [Google 的站点地图说明](https://developers.google.com/search/docs/crawling-indexing/sitemaps/build-sitemap) 和 [Google 的 Article 结构化数据说明](https://developers.google.com/search/docs/appearance/structured-data/article)。

## 内置示例素材

示例图文用来展示游记、布光和调色三种写法，标有「示例」。配图由内置 ImageGen 生成，原始文件放在 `source/img/photography/` 的对应文章目录。生成主题为漓江晨雾与远船、江畔近景竹筏、窗边陶壶静物、雨后蓝调街巷。发布自己的图文时，可以逐篇替换这些示例。

<details>
<summary>示例图文件与生成提示</summary>

- `source/img/photography/mist-on-li-river/river-dawn.png`

  Photorealistic editorial landscape photograph, widescreen 2:1 composition, for a quiet Chinese independent photography journal. Li River karst hills at blue-green dawn, layered rounded mountains and fog ribbons, still dark river foreground, tiny boat at right bottom, subtle pale sunrise lifting fog along the right horizon. Natural photographic texture, understated grain, deep forest greens and warm subtle whites, no text, no borders, no logos. Credible camera exposure and atmospheric depth. One uninterrupted landscape photograph.
- `source/img/photography/window-light-study/window-light.png`

  Portrait 3:4 editorial photography of a single ceramic pitcher and pear on parchment linen, dramatic directional sunlight from the left on a sage and toasted ecru set, realistic matte texture and soft long shadow, muted ochre and warm cream, no text or border.
- `source/img/photography/blue-hour-grade/blue-hour.png`

  Landscape 4:3 photographic color grading reference, quiet old Shanghai side street after rain at deep blue hour, warmly lit shop and bike, cool slate building with rusty red accents, reflective stone paving, natural photographic contrast and film grain, no text or border.
- `source/img/photography/mist-on-li-river/river-raft.png`

  Vertical 3:4 photorealistic travel editorial close-up for a Li River photo essay. Low riverbank view after sunrise, long weathered narrow bamboo raft floating parallel to shoreline, sparse wet reeds in the lower corner, pale blue-green fog, far karst mountain peaks barely visible above mist. Natural subtle film texture, soft tonal detail in fog and water, credible Chinese river landscape, no text, logos, or borders. Separate composition from a wide panoramic photograph, minimal and quiet.

</details>
