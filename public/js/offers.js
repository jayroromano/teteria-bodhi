(() => {
  const demo = new URLSearchParams(window.location.search).get('offers-demo') === '1';
  const price = new Intl.NumberFormat('es-ES', { style: 'currency', currency: 'EUR' });
  const section = document.querySelector('#ofertas');
  const nav = document.querySelector('#offers-nav');
  const grid = document.querySelector('#offers-grid');

  function element(tag, label, className) {
    const node = document.createElement(tag);
    node.textContent = label;
    if (className) node.className = className;
    return node;
  }

  function card(offer) {
    const article = element('article', '', 'offer-card');
    const image = document.createElement('img');
    image.src = offer.id ? `/api/offers?id=${encodeURIComponent(offer.id)}` : offer.image;
    image.alt = '';
    image.loading = 'lazy';
    const copy = element('div', '', 'offer-copy');
    const prices = element('div', '', 'offer-prices');
    const original = element('del', price.format(offer.original_cents / 100));
    original.setAttribute('aria-label', `Precio original ${original.textContent}`);
    const promo = element('strong', price.format(offer.promo_cents / 100));
    promo.setAttribute('aria-label', `Precio promocional ${promo.textContent}`);
    prices.append(original, promo);
    copy.append(element('h3', offer.name), element('p', offer.description));
    if (offer.stock !== null) {
      copy.append(element('span', offer.stock === 1 ? 'Queda 1 unidad' : `Quedan ${offer.stock} unidades`, 'offer-stock'));
    }
    const buy = element('button', 'Comprar', 'btn');
    buy.type = 'button';
    buy.disabled = true;
    copy.append(prices, buy);
    article.append(image, copy);
    return article;
  }

  fetch(`/api/offers${demo ? '?demo=1' : ''}`, { cache: 'no-store' })
    .then(response => response.ok ? response.json() : null)
    .then(data => {
      if (!data?.items?.length) return;
      grid.replaceChildren(...data.items.map(card));
      document.querySelector('#offers-preview-note').hidden = false;
      section.hidden = false;
      nav.hidden = false;
    })
    .catch(() => { /* Keep the section hidden if offers are unavailable. */ });
})();
