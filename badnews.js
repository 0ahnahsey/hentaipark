/**
 * Bad.news 站点插件
 *
 * 站点：https://bad.news
 * 结构：Reddit 旧版模板的聚合站。帖子列表为 div.link.show[data-tid]，
 *       播放地址来自列表/详情里的 <video class="my-videos" data-id data-source data-type>。
 *       另一个栏目 /dm 使用文章网格，播放页为 /dm/play/id-<n>。
 */

const SITE = 'https://bad.news';

const FEEDS = {
  hot: { path: '/sort-hot', dm: false },
  latest: { path: '/sort-new', dm: false },
  score: { path: '/sort-score', dm: false },
  better: { path: '/sort-better', dm: false },
  short: { path: '/tag/porn', dm: false },
  long: { path: '/tag/long-porn', dm: false },
  dm: { path: '/dm', dm: true },
};

// 原生 HLS 由应用自己的 Dart 网络栈取清单与分段。若这层网络连不上媒体 CDN，
// 与其让播放器报「网络连接失败」，不如抛 UNSUPPORTED 交给 webVideo 网页播放。
async function probeOk(source, url, timeout) {
  try {
    const res = await source.http.request({ url, timeout: timeout || 6000 });
    return res.status >= 200 && res.status < 300;
  } catch (error) {
    return false;
  }
}

async function headOk(source, url, timeout) {
  try {
    const res = await source.http.request({ url, method: 'HEAD', timeout: timeout || 6000 });
    return Number(res.status) > 0;
  } catch (error) {
    return false;
  }
}

function resolveUri(uri, base) {
  const value = String(uri || '').trim();
  if (!value) return '';
  if (value.startsWith('/')) {
    const origin = (String(base).match(/^(https:\/\/[^/]+)/i) || [])[1] || '';
    return origin + value;
  }
  if (/^https:\/\//i.test(value)) return value;
  return '';
}

function firstLineUri(text, skipTag) {
  const lines = String(text || '').split('\n').map((line) => line.trim());
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line || line.startsWith('#')) continue;
    if (skipTag && /^#EXT-X-STREAM-INF/i.test(lines[i - 1] || '')) continue;
    return line;
  }
  return '';
}

async function readPlaylist(source, url, timeout) {
  try {
    const res = await source.http.request({ url, timeout });
    return typeof res.body === 'string' ? res.body : '';
  } catch (error) {
    return '';
  }
}

async function hlsReachable(source, masterUrl) {
  const timeout = 6000;
  if (!(await probeOk(source, masterUrl, timeout))) return false;
  const master = await readPlaylist(source, masterUrl, timeout);
  const variantUrl = resolveUri(firstLineUri(master, true), masterUrl);
  if (!variantUrl) return true;
  if (!(await probeOk(source, variantUrl, timeout))) return false;
  const variant = await readPlaylist(source, variantUrl, timeout);
  const segmentUrl = resolveUri(firstLineUri(variant, false), variantUrl);
  if (!segmentUrl) return true;
  return probeOk(source, segmentUrl, timeout);
}

function withPage(path, page) {
  const n = Number(page) || 1;
  return n > 1 ? `${path}/page-${n}` : path;
}

function absolute(value) {
  if (!value) return '';
  const text = String(value).trim();
  if (!text) return '';
  if (text.startsWith('//')) return `https:${text}`;
  if (text.startsWith('/')) return SITE + text;
  if (/^https:\/\//i.test(text)) return text;
  return '';
}

function isoDate(text) {
  const value = String(text || '').trim();
  if (!value) return '';
  const match = value.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})$/);
  if (match) return `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6]}`;
  return '';
}

function readMeta(doc, name) {
  const node = doc.querySelector(`meta[property="${name}"], meta[name="${name}"]`);
  return node ? node.getAttribute('content') || '' : '';
}

function isDmId(id) {
  return /^dm\d+$/.test(String(id || ''));
}

function dmNumber(id) {
  return String(id || '').replace(/^dm/, '');
}

function parseFailure(status, length) {
  return Park.error('PARSE', '站点结构解析失败（HTTP {status}，{len} 字节）', {
    params: { status, len: length },
    status,
  });
}

async function readBody(res) {
  if (typeof res.body === 'string' && res.body) return res.body;
  if (typeof res.text === 'function') {
    try {
      const text = await res.text();
      if (typeof text === 'string') return text;
    } catch (error) {
      return '';
    }
  }
  return '';
}

async function fetchDocument(source, url) {
  const res = await source.http.request({ url, timeout: 20000 });
  const status = Number(res && res.status) || 0;
  const body = await readBody(res);
  if (status === 404) {
    throw Park.error('NOT_FOUND', '内容不存在');
  }
  const challenged = /<title>\s*(Just a moment|Attention Required|请稍候)|_cf_chl_opt|cf-browser-verification/i.test(body);
  if (challenged) {
    throw Park.error('CLOUDFLARE', '站点要求人机验证');
  }
  if (status < 200 || status >= 300) {
    throw Park.error('HTTP', '站点返回 HTTP {status}', {
      params: { status },
      status,
    });
  }
  if (!body.trim()) {
    throw parseFailure(status, 0);
  }
  return { doc: Park.html.parse(body), html: body, status };
}

function hasNextPage(doc, path, page) {
  const wanted = withPage(path, (Number(page) || 1) + 1);
  const links = [...doc.querySelectorAll('.pagination a[href]')];
  return links.some((a) => {
    const href = a.getAttribute('href') || '';
    return href === wanted || href.endsWith(wanted);
  });
}

function postTags(node) {
  const tags = [];
  for (const item of [...node.querySelectorAll('h3 h4.label, h3 a[href^="/tag/"]')]) {
    const text = Park.html.text(item);
    if (text && !tags.includes(text)) tags.push(text);
  }
  return tags;
}

function parsePostItems(doc) {
  const items = [];
  for (const node of [...doc.querySelectorAll('div.link.show')]) {
    const video = node.querySelector('video.my-videos');
    const thumb = node.querySelector('a.thumbnail[href*="/t/"]');
    const dateline = node.querySelector('a.dateline[href*="/t/"]');
    const id = String(
      node.getAttribute('data-tid') ||
        (thumb ? (thumb.getAttribute('href') || '').split('/').pop() : '') ||
        (dateline ? (dateline.getAttribute('href') || '').split('/').pop() : '') ||
        '',
    ).trim();
    if (!/^\d+$/.test(id)) continue;
    const time = node.querySelector('time[datetime]');
    const score = node.querySelector('div.score.likes');
    const author = node.querySelector('a.author');
    const tags = postTags(node);
    const title = Park.html.text(node.querySelector('a.title'));
    const echoNode = node.querySelector('a.thumbnail img[data-echo]');
    const echo = echoNode ? echoNode.getAttribute('data-echo') || '' : '';
    const poster = video ? video.getAttribute('poster') || video.getAttribute('data-poster') || '' : '';
    items.push({
      item: {
        id,
        title: title || '未命名视频',
        cover: absolute(poster) || (/^https:\/\//i.test(echo) ? echo : ''),
        coverAspect: 16 / 9,
        authors: author ? [Park.html.text(author)].filter(Boolean) : [],
        uploaded: isoDate(time ? time.getAttribute('datetime') : Park.html.text(time)),
        likes: score ? Park.utils.parseCount(Park.html.text(score)) : undefined,
        badge: tags[0] || '',
        mediaKind: 'video',
      },
      hasVideo: !!video,
    });
  }
  return items;
}

function parseDmItems(doc) {
  const items = [];
  for (const node of [...doc.querySelectorAll('article .post, div.post.post-medium')]) {
    const link = node.querySelector('a.post-thumb[href*="/dm/play/id-"], a.title[href*="/dm/play/id-"]');
    if (!link) continue;
    const href = link.getAttribute('href') || '';
    const match = href.match(/\/dm\/play\/id-(\d+)/);
    if (!match) continue;
    const titleNode = node.querySelector('a.title');
    const img = node.querySelector('img[data-echo], img[data-src], img');
    let cover = '';
    if (img) {
      cover = absolute(img.getAttribute('data-echo') || img.getAttribute('data-src') || img.getAttribute('src'));
      if (/lightbox-blank|no\.jpg|default_avatar/i.test(cover)) cover = '';
    }
    const title = (titleNode && (titleNode.getAttribute('title') || Park.html.text(titleNode))) || '';
    items.push({
      item: {
        id: `dm${match[1]}`,
        title: (title || '').trim() || '未命名视频',
        cover,
        coverAspect: 16 / 9,
        authors: [],
        mediaKind: 'video',
        badge: 'H 动漫',
      },
      hasVideo: true,
    });
  }
  return items;
}

function lastMatch(list) {
  return list.length ? list[list.length - 1] : null;
}

function parsePostItemsFromHtml(html) {
  const items = [];
  const seen = new Set();
  const tags = [...String(html || '').matchAll(/<video[^>]*class="[^"]*my-videos[^"]*"[^>]*>/gi)];
  for (const match of tags) {
    const tag = match[0];
    const idMatch = /data-id="(\d+)"/i.exec(tag);
    if (!idMatch) continue;
    const id = idMatch[1];
    if (seen.has(id)) continue;
    seen.add(id);
    const prefix = html.slice(Math.max(0, match.index - 4000), match.index);
    const titleMatch = lastMatch([...prefix.matchAll(/<a[^>]*class="[^"]*title[^"]*"[^>]*>([\s\S]*?)<\/a>/gi)]);
    const authorMatch = lastMatch([...prefix.matchAll(/<a[^>]*class="[^"]*author[^"]*"[^>]*>([\s\S]*?)<\/a>/gi)]);
    const timeMatch = lastMatch([...prefix.matchAll(/<time[^>]*datetime="([^"]+)"/gi)]);
    const scoreMatch = lastMatch([...prefix.matchAll(/class="[^"]*score[^"]*"[^>]*>([\s\S]*?)<\/div>/gi)]);
    const poster = (/poster="([^"]+)"/i.exec(tag) || [])[1] || '';
    const title = titleMatch ? stripTags(titleMatch[1]) : '';
    const author = authorMatch ? stripTags(authorMatch[1]) : '';
    const score = scoreMatch ? stripTags(scoreMatch[1]) : '';
    items.push({
      item: {
        id,
        title: title || '未命名视频',
        cover: absolute(poster),
        coverAspect: 16 / 9,
        authors: author ? [author] : [],
        uploaded: isoDate(timeMatch ? timeMatch[1] : ''),
        likes: score ? Park.utils.parseCount(score) : undefined,
        mediaKind: 'video',
      },
      hasVideo: true,
    });
  }
  return items;
}

function parseDmItemsFromHtml(html) {
  const items = [];
  const seen = new Set();
  const text = String(html || '');
  const links = [...text.matchAll(/<a[^>]*href="\/dm\/play\/id-(\d+)"[^>]*>/gi)];
  for (const match of links) {
    const number = match[1];
    if (seen.has(number)) continue;
    seen.add(number);
    const after = text.slice(match.index, match.index + 1600);
    const imgMatch = /<img[^>]*(?:data-echo|data-src|src)="(https:\/\/[^"]+)"/i.exec(after);
    const titleAttr = /title="([^"]+)"/i.exec(match[0]);
    const titleNode = /<a[^>]*class="[^"]*title[^"]*"[^>]*>([\s\S]*?)<\/a>/i.exec(after);
    let cover = imgMatch ? absolute(imgMatch[1]) : '';
    if (/lightbox-blank|no\.jpg|default_avatar/i.test(cover)) cover = '';
    const title = (titleAttr ? titleAttr[1] : '') || (titleNode ? stripTags(titleNode[1]) : '');
    items.push({
      item: {
        id: `dm${number}`,
        title: (title || '').trim() || '未命名视频',
        cover,
        coverAspect: 16 / 9,
        authors: [],
        mediaKind: 'video',
        badge: 'H 动漫',
      },
      hasVideo: true,
    });
  }
  return items;
}

function stripTags(value) {
  return String(value || '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, ' ')
    .trim();
}

function pickItems(entries) {
  const withVideo = entries.filter((entry) => entry.hasVideo).map((entry) => entry.item);
  if (withVideo.length) return withVideo;
  return entries.map((entry) => entry.item);
}

function dmDescription(doc) {
  const paras = [...doc.querySelectorAll('.detail p, .stui-player__detail p')];
  for (const node of paras) {
    const text = Park.html.text(node);
    if (/^简介\s*[:：]/.test(text)) return text.replace(/^简介\s*[:：]\s*/, '').trim();
  }
  return '';
}


async function hlsVariantEntries(source, masterUrl, headers) {
  let text = '';
  try {
    const res = await source.http.request({ url: masterUrl, timeout: 20000 });
    text = typeof res.body === 'string' ? res.body : '';
  } catch (error) {
    return [];
  }
  if (!/#EXT-X-STREAM-INF/i.test(text)) return [];
  const origin = (String(masterUrl).match(/^(https:\/\/[^/]+)/i) || [])[1] || '';
  const lines = text.split('\n').map((line) => line.trim());
  const entries = [];
  const seen = new Set();
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!/^#EXT-X-STREAM-INF/i.test(line)) continue;
    const uri = lines[i + 1];
    if (!uri || uri.startsWith('#')) continue;
    const url = uri.startsWith('/') ? origin + uri : /^https:\/\//i.test(uri) ? uri : '';
    if (!url || seen.has(url)) continue;
    seen.add(url);
    const height = Number((line.match(/RESOLUTION=\d+x(\d+)/i) || [])[1] || 0);
    entries.push({
      url,
      quality: height || 720,
      label: height ? `${height}P` : '视轨',
      format: 'hls',
      preferred: false,
      headers,
    });
  }
  entries.sort((a, b) => b.quality - a.quality);
  return entries.slice(0, 4);
}

Park.register({
  key: 'badnews',
  name: 'Bad.news',
  version: '0.1.9',
  minAppVersion: '0.13.6',
  type: 'video',
  category: 'adult',
  color: '#ff5a36',
  description: '中文成人视频聚合站，短视频、长视频与 H 动漫在线播放',
  homepage: 'https://bad.news',
  domains: ['bad.news'],
  linkPatterns: ['https?://(?:www\\.)?bad\\.news/t/(\\d+)'],
  idPattern: '^(?:dm)?\\d+$',
  network: { mode: 'auto', vpnHint: true },
  // MP4（H 动漫、ext_tw_video 老帖）必须 native；HLS 在实测网络上 native 也取不到流，
  // 由 videos() 同时给出主清单与各档子清单，播放器切档位时有机会命中可用的一条。
  media: { mode: 'native', scope: 'session', origin: 'https://bad.news' },
  browseLayout: 'grid',
  searchHint: '搜索视频标题、标签或作者',
  defaultFeed: 'hot',
  feeds: [
    { key: 'hot', label: '热门' },
    { key: 'latest', label: '最新' },
    { key: 'score', label: '高分' },
    { key: 'better', label: '精选' },
    { key: 'short', label: '短视频' },
    { key: 'long', label: '长视频' },
    { key: 'dm', label: 'H 动漫' },
  ],

  async feed(key, { page = 1 } = {}) {
    const def = FEEDS[key] || FEEDS.hot;
    const current = Number(page) || 1;
    const { doc, html, status } = await fetchDocument(this, SITE + withPage(def.path, current));
    const domItems = def.dm ? parseDmItems(doc) : parsePostItems(doc);
    let items = pickItems(domItems);
    if (!items.length) {
      items = pickItems(def.dm ? parseDmItemsFromHtml(html) : parsePostItemsFromHtml(html));
    }
    if (!items.length) {
      this.log({ code: 'EMPTY_RESULT', host: 'bad.news', reason: 'UPSTREAM_EMPTY' });
      if (current === 1) throw parseFailure(status, html.length);
    }
    return { items, page: current, hasNext: hasNextPage(doc, def.path, current) };
  },

  async search({ keyword, page = 1 } = {}) {
    const query = String(keyword || '').trim();
    if (!query) return { items: [], page: 1, hasNext: false };
    const current = Number(page) || 1;
    const path = `/search/q-${encodeURIComponent(query)}/via-log`;
    const { doc, html, status } = await fetchDocument(this, SITE + withPage(path, current));
    let items = pickItems(parsePostItems(doc));
    if (!items.length) items = pickItems(parsePostItemsFromHtml(html));
    if (!items.length && current === 1) {
      this.log({ code: 'EMPTY_RESULT', host: 'bad.news', reason: 'UPSTREAM_EMPTY' });
      throw parseFailure(status, html.length);
    }
    return { items, page: current, hasNext: hasNextPage(doc, path, current) };
  },

  async detail(id, preview) {
    const key = String(id || '').trim();
    if (isDmId(key)) {
      const { doc } = await fetchDocument(this, `${SITE}/dm/play/id-${dmNumber(key)}`);
      const title = Park.html.text(doc.querySelector('h1.title')) || (preview && preview.id === key ? preview.title : '');
      const desc = dmDescription(doc);
      const tags = [...doc.querySelectorAll('a[href^="/dm/tag/"]')]
        .map((a) => Park.html.text(a).replace(/\s*[(（]\d+[)）]$/, ''))
        .filter(Boolean);
      const unique = [...new Set(tags)];
      return {
        id: key,
        title: title || '未命名视频',
        url: `${SITE}/dm/play/id-${dmNumber(key)}`,
        cover: absolute(readMeta(doc, 'og:image')),
        description: desc || '',
        authors: [],
        tags: unique.length
          ? [{ namespace: 'tag', label: '标签', tags: unique.map((name) => ({ name, keyword: name })) }]
          : [],
        mediaKind: 'video',
        chapters: null,
        singleChapterId: '_',
      };
    }

    if (!/^\d+$/.test(key)) {
      throw Park.error('NOT_FOUND', '内容不存在');
    }
    const { doc } = await fetchDocument(this, `${SITE}/t/${key}`);
    const video = doc.querySelector(`video[data-id="${key}"]`) || doc.querySelector('video.my-videos');
    const titleAttr = readMeta(doc, 'og:title');
    const title = (titleAttr || Park.html.text(doc.querySelector('h1, a.title'))).trim();
    const descAttr = (readMeta(doc, 'og:description') || '').trim();
    const author = doc.querySelector('a.author');
    const time = doc.querySelector('time[datetime]');
    const score = doc.querySelector('div.score.likes');
    const tags = postTags(doc);
    const unique = [...new Set(tags)];
    return {
      id: key,
      title: title || '未命名视频',
      url: `${SITE}/t/${key}`,
      cover: absolute(readMeta(doc, 'og:image') || (video ? video.getAttribute('data-poster') : '')),
      description: descAttr && descAttr !== title ? descAttr : '',
      authors: author ? [Park.html.text(author)].filter(Boolean) : [],
      uploaded: isoDate(time ? time.getAttribute('datetime') : Park.html.text(time)),
      likes: score ? Park.utils.parseCount(Park.html.text(score)) : undefined,
      tags: unique.length
        ? [{ namespace: 'tag', label: '标签', tags: unique.map((name) => ({ name, keyword: name })) }]
        : [],
      mediaKind: 'video',
      chapters: null,
      singleChapterId: '_',
    };
  },

  async videos(id) {
    const key = String(id || '').trim();
    const url = isDmId(key) ? `${SITE}/dm/play/id-${dmNumber(key)}` : `${SITE}/t/${key}`;
    if (!isDmId(key) && !/^\d+$/.test(key)) {
      throw Park.error('NOT_FOUND', '内容不存在');
    }
    const { doc } = await fetchDocument(this, url);
    const video = isDmId(key)
      ? doc.querySelector('video.my-videos')
      : doc.querySelector(`video[data-id="${key}"]`) || doc.querySelector('video.my-videos');
    const media = video ? absolute(video.getAttribute('data-source') || video.getAttribute('src')) : '';
    if (!media) {
      this.log({ code: 'EMPTY_RESULT', host: 'bad.news', reason: 'NO_VIDEO' });
      throw Park.error('UNSUPPORTED', '该作品没有可播放的视频');
    }
    const type = String(video.getAttribute('data-type') || '');
    const isHls = /m3u8/i.test(type) || /\.m3u8(\?|$)/i.test(media);
    if (isHls) {
      // 原生 HLS 由应用自己的 Dart 网络栈取清单与分段（不走 WebView）。这层网络连不上
      // 媒体 CDN 时播放器只会报「网络连接失败」，所以返回前先自探一条链路：
      // 主清单 → 首档子清单 → 首个分段；任一环不通就抛 UNSUPPORTED，交给 webVideo 网页播放。
      const headers = { Referer: `${SITE}/` };
      const reachable = await hlsReachable(this, media);
      if (!reachable) {
        this.log({ code: 'NETWORK', host: 'video.twimg.com', reason: 'MEDIA_HOST_UNREACHABLE' });
        throw Park.error('UNSUPPORTED', '当前网络连不上视频 CDN，改用原站网页播放');
      }
      // 第一条给主清单（应用自己展开档位并挂音轨）；后面几条给各档视轨子清单，
      // 主清单在部分播放器内核上取流失败时用户可以切到具体档位再试。
      const entries = [
        { url: media, quality: 1080, label: '原画', format: 'hls', preferred: true, headers },
      ];
      try {
        const extra = await hlsVariantEntries(this, media, headers);
        entries.push(...extra);
      } catch (error) {
        // 主清单拿不到就只给主清单这条，交给应用处理
      }
      return entries;
    }
    // 直链（MP4）也走同一套原生网络栈：twitter 的老帖 MP4 同样挂在 video.twimg.com，
    // 连不上就交给网页播放，免得用户只看到「网络连接失败」。
    const host = (media.match(/^https:\/\/([^/]+)/i) || [])[1] || '';
    if (host === 'video.twimg.com' && !(await headOk(this, media, 6000))) {
      this.log({ code: 'NETWORK', host, reason: 'MEDIA_HOST_UNREACHABLE' });
      throw Park.error('UNSUPPORTED', '当前网络连不上视频 CDN，改用原站网页播放');
    }
    return [
      {
        url: media,
        quality: 1080,
        label: '原画',
        preferred: true,
        headers: { Referer: `${SITE}/` },
      },
    ];
  },

  async webVideo(id) {
    const key = String(id || '').trim();
    if (isDmId(key)) {
      return {
        url: `${SITE}/dm/play/id-${dmNumber(key)}`,
        navigationDomains: ['bad.news'],
        frameDomains: ['v.hersav.me'],
      };
    }
    if (!/^\d+$/.test(key)) {
      throw Park.error('NOT_FOUND', '内容不存在');
    }
    return {
      url: `${SITE}/t/${key}`,
      navigationDomains: ['bad.news'],
      frameDomains: ['video.twimg.com', 'pbs.twimg.com'],
    };
  },

  i18n: {
    'zh-Hant': {
      '热门': '熱門',
      '最新': '最新',
      '高分': '高分',
      '精选': '精選',
      '短视频': '短影音',
      '长视频': '長影音',
      'H 动漫': 'H 動漫',
      '中文成人视频聚合站，短视频、长视频与 H 动漫在线播放':
        '中文成人影片聚合站，短影音、長影音與 H 動漫線上播放',
      '搜索视频标题、标签或作者': '搜尋影片標題、標籤或作者',
      '未命名视频': '未命名影片',
      '内容不存在': '內容不存在',
      '站点要求人机验证': '站點要求人機驗證',
      '站点返回 HTTP {status}': '站點回傳 HTTP {status}',
      '站点结构解析失败': '站點結構解析失敗',
      '该作品没有可播放的视频': '該作品沒有可播放的影片',
      '该视频使用 HLS 流，改用原站网页播放': '該影片使用 HLS 串流，改用原站網頁播放',
      '站点结构解析失败（HTTP {status}，{len} 字节）': '站點結構解析失敗（HTTP {status}，{len} 位元組）',
    },
    'ja': {
      '热门': '人気',
      '最新': '最新',
      '高分': '高評価',
      '精选': '特選',
      '短视频': 'ショート動画',
      '长视频': 'ロング動画',
      'H 动漫': 'H アニメ',
      '中文成人视频聚合站，短视频、长视频与 H 动漫在线播放':
        '中国語のアダルト動画まとめサイト。ショート動画・ロング動画・H アニメを再生できます',
      '搜索视频标题、标签或作者': 'タイトル・タグ・投稿者で検索',
      '未命名视频': '無題の動画',
      '内容不存在': 'コンテンツが存在しません',
      '站点要求人机验证': 'サイトが人間による確認を要求しています',
      '站点返回 HTTP {status}': 'サイトが HTTP {status} を返しました',
      '站点结构解析失败': 'サイト構造の解析に失敗しました',
      '该作品没有可播放的视频': 'この作品には再生できる動画がありません',
      '该视频使用 HLS 流，改用原站网页播放': 'この動画は HLS 配信のため、元サイトのページで再生します',
      '站点结构解析失败（HTTP {status}，{len} 字节）': 'サイト構造の解析に失敗しました（HTTP {status}、{len} バイト）',
    },
    'ko': {
      '热门': '인기',
      '最新': '최신',
      '高分': '고득점',
      '精选': '추천',
      '短视频': '숏폼',
      '长视频': '롱폼',
      'H 动漫': 'H 애니',
      '中文成人视频聚合站，短视频、长视频与 H 动漫在线播放':
        '중국어 성인 영상 모음 사이트입니다. 숏폼, 롱폼, H 애니를 재생할 수 있습니다',
      '搜索视频标题、标签或作者': '영상 제목, 태그, 작성자 검색',
      '未命名视频': '제목 없는 영상',
      '内容不存在': '콘텐츠가 존재하지 않습니다',
      '站点要求人机验证': '사이트가 사람 확인을 요구합니다',
      '站点返回 HTTP {status}': '사이트가 HTTP {status} 를 반환했습니다',
      '站点结构解析失败': '사이트 구조를 해석하지 못했습니다',
      '该作品没有可播放的视频': '이 작품에는 재생할 수 있는 영상이 없습니다',
      '该视频使用 HLS 流，改用原站网页播放': '이 영상은 HLS 스트림이라 원본 사이트 페이지에서 재생합니다',
      '站点结构解析失败（HTTP {status}，{len} 字节）': '사이트 구조를 해석하지 못했습니다 (HTTP {status}, {len} 바이트)',
    },
    'en': {
      '热门': 'Popular',
      '最新': 'New',
      '高分': 'Top rated',
      '精选': 'Featured',
      '短视频': 'Short clips',
      '长视频': 'Long videos',
      'H 动漫': 'Hentai anime',
      '中文成人视频聚合站，短视频、长视频与 H 动漫在线播放':
        'Chinese adult video aggregator with short clips, long videos and hentai anime streaming',
      '搜索视频标题、标签或作者': 'Search titles, tags or uploaders',
      '未命名视频': 'Untitled video',
      '内容不存在': 'Content does not exist',
      '站点要求人机验证': 'The site requires human verification',
      '站点返回 HTTP {status}': 'The site returned HTTP {status}',
      '站点结构解析失败': 'Failed to parse the site structure',
      '该作品没有可播放的视频': 'This work has no playable video',
      '该视频使用 HLS 流，改用原站网页播放': 'This video uses an HLS stream, so it plays on the original site page',
      '站点结构解析失败（HTTP {status}，{len} 字节）': 'Failed to parse the site structure (HTTP {status}, {len} bytes)',
    },
    'es': {
      '热门': 'Popular',
      '最新': 'Recientes',
      '高分': 'Mejor valorados',
      '精选': 'Destacados',
      '短视频': 'Clips cortos',
      '长视频': 'Vídeos largos',
      'H 动漫': 'Anime hentai',
      '中文成人视频聚合站，短视频、长视频与 H 动漫在线播放':
        'Agregador chino de vídeo adulto con clips cortos, vídeos largos y anime hentai',
      '搜索视频标题、标签或作者': 'Buscar títulos, etiquetas o autores',
      '未命名视频': 'Vídeo sin título',
      '内容不存在': 'El contenido no existe',
      '站点要求人机验证': 'El sitio requiere verificación humana',
      '站点返回 HTTP {status}': 'El sitio devolvió HTTP {status}',
      '站点结构解析失败': 'No se pudo analizar la estructura del sitio',
      '该作品没有可播放的视频': 'Esta obra no tiene vídeo reproducible',
      '该视频使用 HLS 流，改用原站网页播放': 'Este vídeo usa un flujo HLS y se reproduce en la página del sitio original',
      '站点结构解析失败（HTTP {status}，{len} 字节）': 'No se pudo analizar la estructura del sitio (HTTP {status}, {len} bytes)',
    },
    'ru': {
      '热门': 'Популярное',
      '最新': 'Новое',
      '高分': 'Лучшие оценки',
      '精选': 'Избранное',
      '短视频': 'Короткие клипы',
      '长视频': 'Длинные видео',
      'H 动漫': 'Хентай-аниме',
      '中文成人视频聚合站，短视频、长视频与 H 动漫在线播放':
        'Китайский агрегатор взрослого видео: короткие клипы, длинные видео и хентай-аниме',
      '搜索视频标题、标签或作者': 'Поиск по названию, тегам или автору',
      '未命名视频': 'Видео без названия',
      '内容不存在': 'Содержимое не существует',
      '站点要求人机验证': 'Сайт требует проверки человека',
      '站点返回 HTTP {status}': 'Сайт вернул HTTP {status}',
      '站点结构解析失败': 'Не удалось разобрать структуру сайта',
      '该作品没有可播放的视频': 'Для этой работы нет доступного видео',
      '该视频使用 HLS 流，改用原站网页播放': 'Видео использует HLS-поток и воспроизводится на странице исходного сайта',
      '站点结构解析失败（HTTP {status}，{len} 字节）': 'Не удалось разобрать структуру сайта (HTTP {status}, {len} байт)',
    },
    'ar': {
      '热门': 'الأكثر شعبية',
      '最新': 'الأحدث',
      '高分': 'الأعلى تقييمًا',
      '精选': 'مختارة',
      '短视频': 'مقاطع قصيرة',
      '长视频': 'فيديوهات طويلة',
      'H 动漫': 'أنمي هنتاي',
      '中文成人视频聚合站，短视频、长视频与 H 动漫在线播放':
        'مجمّع فيديوهات للبالغين بالصينية مع مقاطع قصيرة وفيديوهات طويلة وأنمي هنتاي',
      '搜索视频标题、标签或作者': 'ابحث في العناوين أو الوسوم أو الناشرين',
      '未命名视频': 'فيديو بلا عنوان',
      '内容不存在': 'المحتوى غير موجود',
      '站点要求人机验证': 'يتطلب الموقع تحققًا بشريًا',
      '站点返回 HTTP {status}': 'أعاد الموقع HTTP {status}',
      '站点结构解析失败': 'تعذّر تحليل بنية الموقع',
      '该作品没有可播放的视频': 'لا يوجد فيديو قابل للتشغيل لهذا العمل',
      '该视频使用 HLS 流，改用原站网页播放': 'هذا الفيديو يستخدم بث HLS ويُشغَّل في صفحة الموقع الأصلي',
      '站点结构解析失败（HTTP {status}，{len} 字节）': 'تعذّر تحليل بنية الموقع (HTTP {status}، {len} بايت)',
    },
  },
});
