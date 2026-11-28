(() => {
  const demo = new URLSearchParams(window.location.search).get('offers-demo') === '1';
  const price = new Intl.NumberFormat('es-ES', { style: 'currency', currency: 'EUR' });
  const section = document.querySelector('#ofertas');
  const nav = document.querySelector('#offers-nav');
  const grid = document.querySelector('#offers-grid');
  const dialog = document.querySelector('#offer-order-dialog');
  const form = document.querySelector('#offer-order-form');
  const submit = form.querySelector('button[type="submit"]');
  const close = document.querySelector('#offer-order-close');
  const feedback = document.querySelector('#offer-order-feedback');
  const refresh = document.querySelector('#offer-order-refresh');
  const ticket = document.querySelector('#offer-customer-ticket');
  let order;
  let busy = false;

  function renderStatus(label) {
    feedback.textContent = `${label} · ${price.format(order.amount / 100)} · Pedido ${order.id.slice(0, 8)}`;
  }

  function openOrder(offer) {
    order = { offer, requestId: crypto.randomUUID(), email: '' };
    form.reset();
    submit.hidden = false;
    refresh.hidden = true;
    ticket.textContent = '';
    feedback.textContent = '';
    document.querySelector('#offer-order-detail').textContent =
      `${offer.name} · ${price.format(offer.promo_cents / 100)} · Sin cobro real`;
    dialog.showModal();
  }

  refresh.addEventListener('click', async () => {
    if (busy) return;
    busy = refresh.disabled = close.disabled = true;
    try {
      const state = await window.bodhiOfferRedeem.showTicket(order.id, ticket);
      const labels = {
        ready: 'Pagado de prueba',
        used: 'Canjeado de prueba',
        expired: 'Caducado',
        pending: 'Pendiente de pago de prueba'
      };
      if (labels[state]) renderStatus(labels[state]);
    } catch (error) {
      ticket.textContent = error.message;
    } finally {
      busy = refresh.disabled = close.disabled = false;
    }
  });
  close.addEventListener('click', () => dialog.close());
  dialog.addEventListener('cancel', event => {
    if (busy) event.preventDefault();
  });

  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (busy || submit.hidden) return;
    const email = form.elements.email.value.trim().toLowerCase();
    if (order.email && order.email !== email) order.requestId = crypto.randomUUID();
    order.email = email;
    busy = submit.disabled = close.disabled = true;
    feedback.textContent = 'Creando pedido…';
    try {
      const response = await fetch('/api/offer-orders', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'BodhiPreview' },
        body: JSON.stringify({ offer_id: order.offer.id, request_id: order.requestId, email })
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || 'No se pudo crear el pedido.');
      if (data.status === 'expired') {
        feedback.textContent = 'Este pedido ha caducado. Cierra la ventana y abre una compra nueva.';
      } else {
        order.id = data.id;
        order.amount = data.amount_cents;
        refresh.hidden = false;
        const state = data.status === 'test_paid' ? 'Pagado de prueba' : 'Pendiente de pago de prueba';
        renderStatus(state);
      }
      submit.hidden = true;
    } catch (error) {
      feedback.textContent = error.message;
    } finally {
      busy = submit.disabled = close.disabled = false;
    }
  });

  function element(tag, label, className) {
    const node = document.createElement(tag);
    node.textContent = label;
    if (className) node.className = className;
    return node;
  }

  function card(offer, checkoutReady) {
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
    buy.disabled = !offer.id || !checkoutReady || !crypto.randomUUID;
    if (!buy.disabled) buy.addEventListener('click', () => openOrder(offer));
    copy.append(prices, buy);
    article.append(image, copy);
    return article;
  }

  const offersRequest = fetch(`/api/offers${demo ? '?demo=1' : ''}`, { cache: 'no-store' })
    .then(response => response.ok ? response.json() : null);
  const checkoutRequest = demo ? Promise.resolve(null) : fetch('/api/offer-orders', { cache: 'no-store' })
    .then(response => response.ok ? response.json() : null)
    .catch(() => null);

  Promise.all([offersRequest, checkoutRequest])
    .then(([data, checkout]) => {
      if (!data?.items?.length) return;
      grid.replaceChildren(...data.items.map(offer => card(offer, checkout?.available)));
      const note = document.querySelector('#offers-preview-note');
      if (checkout?.available) note.textContent = 'Vista de prueba. Los pedidos quedan pendientes hasta simular el pago.';
      note.hidden = false;
      section.hidden = false;
      nav.hidden = false;
    })
    .catch(() => { /* Keep the section hidden if offers are unavailable. */ });
})();
