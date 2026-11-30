// Shared behaviour for the language guides: copy and "Open in checker" buttons
// on every example, light highlighting of comments and directives, and the
// table of contents.

const enc = (text) => {
  const bytes = new TextEncoder().encode(text);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};
const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

for (const fig of document.querySelectorAll('figure.ex')) {
  const pre = fig.querySelector('pre');
  const cap = fig.querySelector('figcaption');
  if (!pre || !cap) continue;
  const text = pre.textContent.replace(/^\n/, '').replace(/\s+$/, '') + '\n';
  // comments: D2 "#", Mermaid "%%", PlantUML "'" (and /' '/ blocks)
  let inBlock = false;
  pre.innerHTML = '<code>' + text.split('\n').map((line) => {
    const t = line.trim();
    const isComment = inBlock || /^(#|%%|'|\/')/.test(t);
    if (t.startsWith("/'") && !t.includes("'/", 2)) inBlock = true;
    else if (inBlock && t.includes("'/")) inBlock = false;
    if (!isComment) return esc(line);
    return /@(initial|start|final|end|ltl|var|concurrent)\b/i.test(t) ? `<span class="d">${esc(line)}</span>` : `<span class="c">${esc(line)}</span>`;
  }).join('\n') + '</code>';

  const title = document.createElement('span');
  title.className = 'title';
  title.append(...cap.childNodes);
  cap.append(title);
  const copy = document.createElement('button');
  copy.type = 'button';
  copy.textContent = 'Copy';
  copy.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(text);
      copy.textContent = 'Copied';
    } catch {
      copy.textContent = 'Copy failed';
    }
    setTimeout(() => (copy.textContent = 'Copy'), 1500);
  });
  cap.append(copy);
  if (!fig.hasAttribute('data-no-open')) {
    const open = document.createElement('a');
    open.className = 'open';
    open.href = '../index.html#src=' + enc(text);
    open.target = 'checker';
    open.title = 'Opens in the checker, replacing what is in its editor';
    open.textContent = 'Open in checker ↗';
    cap.append(open);
  }
}

// table of contents from the h2 headings
const toc = document.querySelector('.toc ol');
if (toc) {
  const links = [];
  for (const h of document.querySelectorAll('article h2[id]')) {
    const li = document.createElement('li');
    const a = document.createElement('a');
    a.href = '#' + h.id;
    a.textContent = h.dataset.short || h.textContent;
    li.append(a);
    toc.append(li);
    links.push([h, a]);
  }
  const mark = () => {
    let cur = links[0];
    for (const l of links) if (l[0].getBoundingClientRect().top < 120) cur = l;
    for (const [, a] of links) a.classList.toggle('active', cur && a === cur[1]);
  };
  addEventListener('scroll', mark, { passive: true });
  mark();
}
