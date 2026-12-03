// The About page's contents list, as on the guide pages (docs/guide.js), plus the page title.
(function () {
  const toc = document.querySelector('.toc ol');
  const heads = [...document.querySelectorAll('article h1, article h2')];
  const slug = (t) => t.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'section';
  const links = [];
  for (const h of heads) {
    if (!h.id) h.id = slug(h.textContent);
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
})();
