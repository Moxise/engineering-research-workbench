(() => {
  'use strict';

  let browserReader;
  let activeReader;
  let opening = false;
  const refreshDelay = 2000;
  const stylesheetPaths = ['/floating-reader.css', '/vendor/github.min.css'];

  function previewHtml(preview) {
    const copy = preview.cloneNode(true);
    const originals = preview.querySelectorAll('img');
    copy.querySelectorAll('img').forEach((image, index) => {
      const {naturalWidth, naturalHeight} = originals[index];
      if (naturalWidth && naturalHeight && !image.hasAttribute('width') && !image.hasAttribute('height')) {
        image.width = naturalWidth;
        image.height = naturalHeight;
      }
    });
    copy.querySelectorAll('.mermaid > svg').forEach(svg => {
      const diagram = preview.ownerDocument.createElement('img');
      diagram.alt = svg.getAttribute('aria-label') || 'Mermaid 图';
      const viewBox = svg.viewBox.baseVal;
      if (viewBox.width && viewBox.height) {
        diagram.width = Math.ceil(viewBox.width);
        diagram.height = Math.ceil(viewBox.height);
      }
      svg.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
      diagram.src = `data:image/svg+xml,${encodeURIComponent(svg.outerHTML)}`;
      svg.replaceWith(diagram);
    });
    return copy.innerHTML;
  }

  function readingPosition(preview, preserve = false) {
    if (!preview.clientHeight || preview.scrollTop < 2) return {};
    const edge = preview.getBoundingClientRect().top;
    const blocks = [...preview.children].filter(node => node.matches('.md-block'));
    const block = blocks.find(node => node.getBoundingClientRect().bottom > edge);
    const progress = preview.scrollTop / Math.max(1, preview.scrollHeight - preview.clientHeight);
    if (!block) return {progress};
    const rect = block.getBoundingClientRect();
    return {
      line: block.dataset.line,
      fraction: Math.max(0, (edge - rect.top) / Math.max(1, rect.height)),
      progress,
      text: preserve ? block.textContent.trim() : '',
    };
  }

  function restorePosition(content, {line, fraction, progress, text}) {
    const blocks = [...content.children].filter(node => node.matches('.md-block'));
    let block = blocks.find(node => node.dataset.line === line);
    if (text && block?.textContent.trim() !== text) {
      const matching = blocks.filter(node => node.textContent.trim() === text);
      block = matching.reduce((nearest, node) =>
        !nearest || Math.abs(node.dataset.line - line) < Math.abs(nearest.dataset.line - line) ? node : nearest, null) || block;
    }
    content.scrollTop = 0;
    if (block) {
      const rect = block.getBoundingClientRect();
      content.scrollTop = rect.top - content.getBoundingClientRect().top + rect.height * fraction;
    } else if (progress) {
      content.scrollTop = (content.scrollHeight - content.clientHeight) * progress;
    }
  }

  function loadReaderStyles(doc) {
    const links = [...document.querySelectorAll('link[rel="stylesheet"]')];
    return Promise.all(stylesheetPaths.map(path => {
      const link = doc.createElement('link');
      link.rel = 'stylesheet';
      link.href = links.find(item => new URL(item.href).pathname === path)?.href || new URL(path, location.href).href;
      return new Promise(resolve => {
        link.onload = link.onerror = resolve;
        doc.head.append(link);
      });
    }));
  }

  function mountOutline(doc, shell, content) {
    const button = shell.querySelector('.reader-outline-toggle');
    const panel = shell.querySelector('.reader-outline');
    const list = panel.querySelector('.reader-outline-list');
    const excerpt = panel.querySelector('.reader-outline-excerpt');
    const jump = panel.querySelector('.reader-outline-jump');
    let entries = [];
    let selected;

    function sectionBoundary(heading) {
      const block = heading.parentElement;
      return block.parentElement === content && block.matches('.md-block') && block.firstElementChild === heading
        ? block : heading;
    }

    function preview(entry, scrollTop = 0) {
      selected?.button.removeAttribute('aria-current');
      selected = entry;
      entry.button.setAttribute('aria-current', 'true');
      const range = doc.createRange();
      range.setStartBefore(sectionBoundary(entry.heading));
      const nextSection = entries.slice(entry.index + 1).find(next => next.level <= entry.level);
      if (nextSection) range.setEndBefore(sectionBoundary(nextSection.heading));
      else range.setEnd(content, content.childNodes.length);
      const fragment = range.cloneContents();
      fragment.querySelectorAll('[id]').forEach(node => node.removeAttribute('id'));
      fragment.querySelectorAll('a[href]').forEach(link => link.removeAttribute('href'));
      excerpt.replaceChildren(fragment);
      excerpt.scrollTop = scrollTop;
    }

    function currentSection() {
      const edge = content.getBoundingClientRect().top + 24;
      return entries.findLast(entry => entry.heading.getBoundingClientRect().top <= edge) || entries[0];
    }

    function close() {
      panel.hidden = true;
      content.inert = false;
      button.setAttribute('aria-expanded', 'false');
      selected = undefined;
      list.replaceChildren();
      excerpt.replaceChildren();
    }

    function renderList(entry, scrollTop) {
      const items = entries.map(item => {
        const option = item.button = doc.createElement('button');
        option.type = 'button';
        option.textContent = item.label;
        option.dataset.heading = item.key;
        option.style.setProperty('--reader-heading-depth', item.depth);
        option.onclick = () => preview(item);
        return option;
      });
      list.replaceChildren(...items);
      preview(entry, scrollTop);
      entry.button.scrollIntoView({block:'nearest', inline:'nearest'});
    }

    button.onclick = () => {
      if (!panel.hidden) {
        close();
        return;
      }
      panel.hidden = false;
      content.inert = true;
      button.setAttribute('aria-expanded', 'true');
      renderList(currentSection());
      selected.button.focus({preventScroll:true});
    };
    jump.onclick = () => {
      if (!selected) return;
      const {heading} = selected;
      close();
      const offset = heading.getBoundingClientRect().top - content.getBoundingClientRect().top;
      content.scrollTop += offset - 12;
      heading.tabIndex = -1;
      heading.focus({preventScroll:true});
    };
    shell.addEventListener('keydown', event => {
      if (event.key !== 'Escape' || panel.hidden) return;
      event.preventDefault();
      close();
      button.focus();
    });

    return {
      setCollapsed(collapsed) {
        if (collapsed && !panel.hidden) close();
        button.hidden = collapsed;
      },
      refresh(preserve) {
        if (!preserve && !panel.hidden) close();
        const parents = [];
        const counts = new Map();
        const headings = [...content.querySelectorAll('h1, h2, h3, h4, h5, h6')]
          .filter(heading => !heading.closest('blockquote'));
        entries = headings.map((heading, index) => {
          const level = Number(heading.tagName[1]);
          const label = heading.textContent.trim().replace(/\s+/g, ' ') || '无标题';
          while (parents.at(-1)?.level >= level) parents.pop();
          const path = `${parents.at(-1)?.key || ''}/${JSON.stringify([level, label])}`;
          const count = (counts.get(path) || 0) + 1;
          counts.set(path, count);
          const entry = {heading, index, level, label, depth: parents.length, key: `${path}:${count}`};
          parents.push(entry);
          return entry;
        });
        button.disabled = entries.length === 0;
        button.title = entries.length ? '浏览章节目录' : '正文没有标题';
        if (panel.hidden) return;
        if (!entries.length) {
          close();
          content.focus({preventScroll:true});
          return;
        }
        const focused = entries.find(entry => entry.key === doc.activeElement?.dataset.heading);
        const focusInList = list.contains(doc.activeElement);
        const previous = entries.find(entry => entry.key === selected?.key);
        renderList(previous || currentSection(), previous ? excerpt.scrollTop : 0);
        if (focusInList) (focused || selected).button.focus({preventScroll:true});
      },
    };
  }

  function mountReader(doc, mode) {
    doc.documentElement.lang = 'zh-CN';
    doc.documentElement.dataset.floatingReader = '';
    const shell = doc.createElement('main');
    shell.className = 'reader-shell';
    shell.innerHTML = `<header class="reader-header">
      <h1 class="reader-title">悬浮阅读</h1>
      <button type="button" class="reader-outline-toggle" aria-controls="reader-outline" aria-expanded="false" disabled>目录</button>
      <button type="button" class="reader-pin" hidden></button>
      <button type="button" class="reader-collapse" aria-controls="reader-content" aria-expanded="true">收起</button>
      <span class="reader-state" role="status"></span>
    </header>
    <article id="reader-content" class="reader-content" aria-label="条目正文" tabindex="0"></article>
    <aside id="reader-outline" class="reader-outline" aria-label="章节导航" hidden>
      <nav class="reader-outline-list" aria-label="笔记目录"></nav>
      <section class="reader-outline-detail" aria-label="章节预览">
        <div class="reader-outline-bar"><span>章节预览</span><button type="button" class="reader-outline-jump">跳转到此处</button></div>
        <div class="reader-content reader-outline-excerpt" aria-label="预览正文" tabindex="0"></div>
      </section>
    </aside>`;
    const title = shell.querySelector('.reader-title');
    const pin = shell.querySelector('.reader-pin');
    const toggle = shell.querySelector('.reader-collapse');
    const status = shell.querySelector('.reader-state');
    const content = shell.querySelector('#reader-content');
    doc.body.replaceChildren(shell);
    const outline = mountOutline(doc, shell, content);

    if (mode === 'desktop') {
      let pinned = true;
      function paintPin() {
        pin.textContent = pinned ? '取消置顶' : '置顶';
        pin.setAttribute('aria-pressed', String(pinned));
      }
      pin.hidden = false;
      paintPin();
      pin.onclick = async () => {
        pin.disabled = true;
        status.textContent = '';
        try {
          pinned = await window.pywebview.api.reader_set_pinned(!pinned);
          paintPin();
        } catch {
          status.textContent = '置顶切换失败';
        } finally {
          pin.disabled = false;
        }
      };
    }
    const modeLabel = mode === 'desktop' ? '' : mode === 'pip' ? '已置顶' : '普通窗口 · 无置顶';
    status.textContent = modeLabel;

    let collapsedPosition = null;
    let expandedSize;
    const view = doc.defaultView;
    const desktopApi = window.pywebview?.api;
    if (mode === 'desktop' && !desktopApi?.reader_set_collapsed) toggle.hidden = true;
    toggle.onclick = async () => {
      const collapse = collapsedPosition === null;
      const position = collapsedPosition || readingPosition(content, true);
      toggle.disabled = true;
      status.textContent = modeLabel;
      try {
        if (mode === 'desktop') {
          await desktopApi.reader_set_collapsed(collapse);
        } else {
          if (collapse) expandedSize = [view.innerWidth, view.innerHeight];
          const [width, height] = collapse ? [360, 54] : expandedSize;
          view.resizeBy(width - view.innerWidth, height - view.innerHeight);
        }
        collapsedPosition = collapse ? position : null;
        content.hidden = collapse;
        outline.setCollapsed(collapse);
        toggle.textContent = collapse ? '展开' : '收起';
        toggle.setAttribute('aria-expanded', String(!collapse));
        if (!collapse) view.requestAnimationFrame(() => {
          if (!collapsedPosition) restorePosition(content, position);
        });
      } catch {
        status.textContent = '窗口大小调整失败';
      } finally {
        toggle.disabled = false;
      }
    };

    let displayedHtml;
    function show(snapshot, preserve = false) {
      const position = preserve ? collapsedPosition || readingPosition(content, true) : snapshot.position;
      doc.documentElement.dataset.theme = snapshot.theme;
      title.textContent = title.title = snapshot.title;
      doc.title = `${snapshot.title} · 悬浮阅读`;
      shell.style.setProperty('--reader-font-size', snapshot.fontSize);
      if (preserve && displayedHtml === snapshot.html) return;
      const fragment = window.DOMPurify.sanitize(snapshot.html, {
        RETURN_DOM_FRAGMENT: true,
        ADD_TAGS: ['mjx-container', 'use'],
        FORBID_TAGS: ['base', 'button', 'form', 'iframe', 'object', 'embed', 'link', 'meta', 'select', 'textarea'],
      });
      fragment.querySelectorAll('style').forEach(node => {
        if (!node.closest('svg')) node.remove();
      });
      fragment.querySelectorAll('input').forEach(node => {
        if (node.type === 'checkbox') node.disabled = true;
        else node.remove();
      });
      fragment.querySelectorAll('use').forEach(node => {
        for (const attr of ['href', 'xlink:href']) {
          if (!node.getAttribute(attr)?.startsWith('#')) node.removeAttribute(attr);
        }
      });
      fragment.querySelectorAll('a').forEach(link => {
        const href = link.getAttribute('href');
        link.removeAttribute('xlink:href');
        if (!href || href === '#' || link.hasAttribute('data-wiki')) {
          link.removeAttribute('href');
        } else if (href.startsWith('#')) {
          link.onclick = event => {
            event.preventDefault();
            doc.getElementById(href.slice(1))?.scrollIntoView({block:'start'});
          };
        } else {
          let url;
          try { url = new URL(href, snapshot.baseUrl); } catch {}
          if (url?.protocol === 'http:' || url?.protocol === 'https:') {
            link.setAttribute('href', url.href);
            link.setAttribute('target', '_blank');
            link.setAttribute('rel', 'noopener noreferrer');
          } else {
            link.removeAttribute('href');
          }
        }
      });
      content.replaceChildren(fragment);
      content.querySelectorAll('table').forEach(table => {
        const scroll = doc.createElement('div');
        scroll.className = 'reader-table';
        table.replaceWith(scroll);
        scroll.append(table);
      });
      if (!content.children.length && !content.textContent.trim()) content.textContent = '暂无正文';
      displayedHtml = snapshot.html;
      if (collapsedPosition) collapsedPosition = position;
      else restorePosition(content, position);
      outline.refresh(preserve);
    }

    return {show, status};
  }

  async function openBrowserReader() {
    if (browserReader && !browserReader.window.closed) {
      browserReader.window.focus();
      return browserReader;
    }
    let child;
    let mode = 'popup';
    if (window.documentPictureInPicture?.requestWindow) {
      try {
        child = await window.documentPictureInPicture.requestWindow({width:540, height:640});
        mode = 'pip';
      } catch {
        if (!navigator.userActivation.isActive) throw new Error('无法开启置顶窗口，请重试');
      }
    }
    child ||= window.open('', '_blank', 'popup,width=540,height=640');
    if (!child) throw new Error('浏览器拦截了阅读窗口，请允许弹出窗口后重试');
    const reader = {
      window: child,
      ready: loadReaderStyles(child.document),
      ...mountReader(child.document, mode),
    };
    child.addEventListener('pagehide', () => {
      if (browserReader === reader) browserReader = undefined;
      if (activeReader?.window === child) stopReader(activeReader);
    }, {once:true});
    browserReader = reader;
    return reader;
  }

  function readerInfo(title, preview) {
    return {
      title,
      fontSize: getComputedStyle(preview).fontSize,
      theme: document.documentElement.dataset.theme || 'light',
    };
  }

  async function publish(session) {
    if (!session.send || activeReader !== session) return;
    try {
      if (!await session.send(session.snapshot, session.revision)) stopReader(session);
    } catch (error) {
      console.warn('悬浮阅读同步失败', error);
    }
  }

  function stopReader(session) {
    clearTimeout(session.refreshTimer);
    session.refreshTimer = undefined;
    session.request?.abort();
    if (activeReader === session) activeReader = undefined;
  }

  async function refreshSaved(session) {
    if (session.isOpen && !await session.isOpen()) {
      stopReader(session);
      return;
    }
    if (session.draft) return;
    const {id, revision} = session;
    const isCurrent = () => activeReader === session && revision === session.revision && !session.hasDraft(id);
    if (!isCurrent()) return;
    const request = session.request = new AbortController();
    const timeout = setTimeout(() => request.abort(), 5000);
    let doc;
    try {
      doc = await session.read(id, request.signal);
    } catch {
      return;
    } finally {
      clearTimeout(timeout);
      session.request = undefined;
    }
    if (!isCurrent() || doc?.id !== id) return;
    const source = doc.body || '';
    const title = doc.title || '未命名条目';
    const sameBody = source === session.source;
    if (sameBody && title === session.snapshot.title) return;
    const html = sameBody ? session.snapshot.html : previewHtml(await session.render(source));
    if (!isCurrent()) return;
    session.source = source;
    session.snapshot = {...session.snapshot, title, html};
    session.revision++;
    await publish(session);
  }

  function scheduleRefresh(session) {
    if (activeReader !== session || !session.send || session.refreshTimer || session.refreshing) return;
    if (session.draft && !session.isOpen) return;
    session.refreshTimer = setTimeout(async () => {
      session.refreshTimer = undefined;
      session.refreshing = true;
      try {
        await refreshSaved(session);
      } catch (error) {
        console.warn('悬浮阅读渲染失败', error);
      } finally {
        session.refreshing = false;
        scheduleRefresh(session);
      }
    }, refreshDelay);
  }

  function sync(id, title, preview) {
    const session = activeReader;
    if (!session || session.id !== id) return;
    const info = readerInfo(title, preview);
    const sameBody = session.source === preview._markdownSource;
    const sameTitle = session.snapshot.title === title;
    if (!session.draft && !session.hasDraft(id) && !(sameBody && sameTitle)) return;
    const reuseHtml = sameBody && session.snapshot.theme === info.theme;
    if (reuseHtml && sameTitle && session.snapshot.fontSize === info.fontSize) return;
    session.source = preview._markdownSource;
    session.snapshot = {...session.snapshot, ...info, html: reuseHtml ? session.snapshot.html : previewHtml(preview)};
    session.revision++;
    publish(session);
  }

  function saved(previousId, savedId) {
    const session = activeReader;
    if (session?.id !== previousId) return;
    session.revision++;
    session.id = savedId;
    session.draft = false;
    scheduleRefresh(session);
  }

  async function open(doc, title, preview, ready, callbacks) {
    if (opening) return;
    const seq = preview._markdownSeq;
    const previous = activeReader;
    const session = {
      ...callbacks,
      id: doc.id, draft: doc.draft, revision: 0, source: preview._markdownSource,
      snapshot: {
        ...readerInfo(title, preview),
        html: previewHtml(preview),
        position: readingPosition(preview),
        baseUrl: location.href,
      },
    };
    opening = true;
    if (previous) stopReader(previous);
    activeReader = session;
    try {
      const api = window.pywebview?.api;
      const reader = api?.desktop_open_reader ? null : await openBrowserReader();
      await ready;
      if (session.source === preview._markdownSource && seq === preview._markdownSeq) {
        session.snapshot.html = previewHtml(preview);
      }
      if (reader) {
        session.window = reader.window;
        await reader.ready;
        if (reader.window.closed) {
          stopReader(session);
          return;
        }
        reader.show(session.snapshot);
        session.send = snapshot => {
          if (reader.window.closed) return false;
          reader.show(snapshot, true);
          return true;
        };
      } else {
        const revision = session.revision;
        const token = await api.desktop_open_reader(session.snapshot);
        session.send = (snapshot, nextRevision) => api.desktop_update_reader(token, nextRevision, snapshot);
        session.isOpen = () => session.send({}, -1);
        if (session.revision > revision) publish(session);
      }
      scheduleRefresh(session);
    } catch (error) {
      if (activeReader === session) {
        activeReader = previous;
        if (previous) scheduleRefresh(previous);
      }
      throw error;
    } finally {
      opening = false;
    }
  }

  window.ERWFloatingReader = {open, sync, saved};
  if (document.documentElement.hasAttribute('data-floating-reader')) {
    window.addEventListener('pywebviewready', async () => {
      const reader = mountReader(document, 'desktop');
      let displayedRevision = -1;
      window.ERWFloatingReader.receive = ({snapshot, revision}) => {
        if (revision <= displayedRevision) return;
        reader.show(snapshot, displayedRevision >= 0);
        displayedRevision = revision;
      };
      try {
        window.ERWFloatingReader.receive(await window.pywebview.api.reader_snapshot());
      } catch {
        reader.status.textContent = '正文载入失败';
      }
    }, {once:true});
  }
})();
